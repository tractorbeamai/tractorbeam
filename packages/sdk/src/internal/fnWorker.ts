import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { Execution } from "../Execution.ts";
import * as Evaluation from "./evaluation.ts";
import type { Handler } from "./fn.ts";
import type { Requirement } from "./resource.ts";
import { project } from "./value.ts";
import { layer, type HandlerLayer } from "./worker.ts";
import {
  executionFields,
  type PhysicalRpc,
  Rejected,
  Results,
  Suspended,
} from "./workerProtocol.ts";

export function batch<const N extends string, I extends Schema.Top, O, E>(
  name: N,
  fn: {
    input: I;
    output: Schema.Schema<O>;
    error: Schema.Schema<E>;
  },
) {
  return Rpc.make(name, {
    payload: {
      ...executionFields,
      results: Schema.optionalKey(Schema.Never),
      inputs: fn.input.pipe(Schema.toType, Schema.NonEmptyArray),
    },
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
    .setPayload({ ...rpc.payloadSchema.fields, results: Schema.optional(Results) })
    .setSuccess(Schema.Array(Schema.Union([rpc.successSchema.value, Suspended])));
}

export function toLayer<D, N extends string, I extends Schema.Top, O, E, R, Id extends string>(
  definition: D,
  rpc: PhysicalRpc<N, I, O, E>,
  handler: Handler<I["Type"], O, E, R>,
  resources: readonly Requirement<never, Id>[],
): HandlerLayer<D, PhysicalRpc<N, I, O, E>, R, Id> {
  return layer(definition, rpc, resources, (assignment) =>
    Effect.scoped(executeBatch(handler, assignment)),
  );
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
    new Set(execution.attempts.map(({ logicalCallId }) => logicalCallId)).size !== inputs.length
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
          Evaluation.run(handler.run(inputs[0]), execution.physicalCallId, results),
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
