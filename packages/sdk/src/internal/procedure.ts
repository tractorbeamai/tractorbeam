import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { Execution } from "../Execution.ts";
import * as Evaluation from "./evaluation.ts";
import type { Handler } from "./fn.ts";
import type { Requirement } from "./resource.ts";
import { project } from "./value.ts";
import {
  executionFields,
  type PhysicalRpc,
  Rejected,
  Results,
  Suspended,
} from "./workerProtocol.ts";

function payload<I extends Schema.Top, R extends Schema.Top>(input: I, results: R) {
  return Schema.Struct({
    ...executionFields,
    results,
    inputs: input.pipe(Schema.toType, Schema.NonEmptyArray),
  }).pipe(Schema.encodeKeys({ executionId: "physicalCallId" }));
}

export function batch<const N extends string, I extends Schema.Top, O, E>(
  name: N,
  fn: {
    input: I;
    output: Schema.Schema<O>;
    error: Schema.Schema<E>;
  },
) {
  return Rpc.make(name, {
    payload: payload(fn.input, Schema.optionalKey(Schema.Never)),
    success: Schema.Array(Schema.Result(Schema.toType(fn.output), Schema.toType(fn.error))),
    error: Rejected,
  });
}

export function procedure<N extends string, I extends Schema.Top, O, E>(
  name: N,
  fn: { input: I; output: Schema.Schema<O>; error: Schema.Schema<E> },
) {
  const rpc = batch(name, fn);
  return rpc
    .setPayload(payload(fn.input, Schema.optional(Results)))
    .setSuccess(Schema.Array(Schema.Union([rpc.successSchema.value, Suspended])));
}

export function delivery<const N extends string, I, E>(
  name: N,
  input: Schema.Codec<I>,
  error: Schema.Schema<E>,
) {
  return batch(name, { input, output: Schema.Void, error });
}

export const RpcId = Symbol.for("@tractorbeam/sdk/Procedure/Rpc");
export const Resources = Symbol.for("@tractorbeam/sdk/Procedure/Resources");

export type AnyImplementation<D, P extends Rpc.Any = Rpc.Any> = Layer.Layer<
  never,
  never,
  object | string | symbol
> & {
  readonly definition: D;
  readonly [RpcId]: P;
  readonly [Resources]: readonly Requirement<never>[];
};

export type Member<D> = (D & { readonly [RpcId]: Rpc.Any }) | AnyImplementation<D>;

export type Implementation<D, P extends Rpc.Any, R, Id extends string = never> = Layer.Layer<
  Rpc.Handler<P["_tag"]>,
  never,
  Exclude<Exclude<R, Execution>, Scope.Scope>
> & {
  readonly definition: D;
  readonly [RpcId]: P;
  readonly [Resources]: readonly Requirement<never, Id>[];
};

export function toLayer<D, N extends string, I extends Schema.Top, O, E, R, Id extends string>(
  definition: D,
  rpc: PhysicalRpc<N, I, O, E>,
  handler: Handler<I["Type"], O, E, R>,
  resources: readonly Requirement<never, Id>[],
): Implementation<D, PhysicalRpc<N, I, O, E>, R, Id> {
  return layer(definition, rpc, resources, (assignment) =>
    Effect.scoped(executeBatch(handler, assignment)),
  );
}

export function writerLayer<D, N extends string, I, E, R>(
  definition: D,
  rpc: ReturnType<typeof delivery<N, I, E>>,
  write: (input: I) => Effect.Effect<void, E, R>,
) {
  return layer(definition, rpc, [], ({ inputs, results, ...execution }) => {
    if (results !== undefined || inputs.length !== 1 || execution.attempts.length !== 1) {
      return Effect.fail(Rejected.make({ reason: "InvalidBatch" }));
    }

    return write(inputs[0]).pipe(
      Effect.provideService(Execution, execution),
      Effect.scoped,
      Effect.result,
      Effect.map((result) => [result]),
    );
  });
}

function layer<D, P extends Rpc.Any, R, Id extends string = never>(
  definition: D,
  rpc: P,
  resources: readonly Requirement<never, Id>[],
  execute: (assignment: Rpc.Payload<P>) => Effect.Effect<Rpc.Success<P>, Rejected, R>,
) {
  // Specialize RpcGroup's union lookup to this single, non-streaming procedure.
  const group = RpcGroup.make(rpc) as RpcGroup.RpcGroup<typeof rpc> & {
    toLayerHandler: (
      tag: P["_tag"],
      run: typeof execute,
    ) => Layer.Layer<Rpc.Handler<P["_tag"]>, never, R>;
  };

  return Object.assign(group.toLayerHandler(rpc._tag, execute), {
    definition,
    [RpcId]: rpc,
    [Resources]: resources,
  });
}

const executeBatch = Effect.fnUntraced(function* <I, O, E, R>(
  handler: Handler<I, O, E, R>,
  {
    inputs,
    results,
    ...execution
  }: Execution["Service"] & {
    readonly results?: typeof Results.Type | undefined;
    readonly inputs: Arr.NonEmptyReadonlyArray<I>;
  },
) {
  const limit = handler.batch?.maxSize ?? 1;

  if (
    (handler.batch && results !== undefined) ||
    !Number.isSafeInteger(limit) ||
    inputs.length < 1 ||
    inputs.length > limit ||
    execution.attempts.length !== inputs.length ||
    new Set(execution.attempts.map(({ invocationId }) => invocationId)).size !== inputs.length
  ) {
    return yield* Rejected.make({ reason: "InvalidBatch" });
  }

  const key = handler.batch?.key;

  if (key && inputs.length > 1) {
    const group = project(inputs[0], key);

    if (inputs.slice(1).some((input) => !Equal.equals(group, project(input, key)))) {
      return yield* Rejected.make({ reason: "InvalidBatch" });
    }
  }

  // The engine chooses the batch. A worker must never split, reorder or
  // wait for additional inputs.
  const run: Effect.Effect<readonly (Result.Result<O, E> | typeof Suspended.Type)[], E, R> =
    handler.batch
      ? handler.run(inputs)
      : Effect.map(
          Evaluation.run(handler.run(inputs[0]), execution.executionId, results),
          (value) => [value],
        );

  const outcome = yield* run.pipe(Effect.provideService(Execution, execution), Effect.result);

  if (Result.isFailure(outcome)) {
    return inputs.map(() => Result.fail(outcome.failure));
  }

  if (outcome.success.length !== inputs.length) {
    return yield* Rejected.make({ reason: "WrongResultCount" });
  }

  return outcome.success;
});
