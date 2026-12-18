import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { Execution, fields } from "../Execution.ts";
import type { Handler } from "../Fn.ts";
import { type PhysicalRpc, project, Rejected } from "../WorkerProtocol.ts";

// A declaration's physical procedure and the worker-side handler that runs it.
export interface Endpoint<N extends string, I extends Schema.Top, O, E, R> {
  readonly rpc: PhysicalRpc<N, I, O, E>;
  readonly execute: (
    assignment: Rpc.Payload<PhysicalRpc<N, I, O, E>>,
  ) => Effect.Effect<Result.Result<readonly O[], E>, Rejected, R>;
}

export function procedure<const N extends string, I extends Schema.Top, O, E, R>(
  name: N,
  fn: {
    input: I;
    output: Schema.Schema<O>;
    error: Schema.Schema<E>;
  },
  implementation: Effect.Effect<Handler<I["Type"], O, E>, never, R>,
): Endpoint<N, I, O, E, R> {
  const rpc: PhysicalRpc<N, I, O, E> = Rpc.make(name, {
    payload: {
      ...fields,
      inputs: fn.input.pipe(Schema.toType, Schema.NonEmptyArray),
    },
    success: Schema.Result(fn.output.pipe(Schema.toType, Schema.Array), Schema.toType(fn.error)),
    error: Rejected,
  });

  // Local and HTTP clients reach this handler with the same domain values.
  const execute = (assignment: Rpc.Payload<typeof rpc>) =>
    Effect.flatMap(implementation, (handler) => executeBatch(handler, assignment));

  return { rpc, execute };
}

export const executeBatch = Effect.fnUntraced(function* <I, O, E>(
  handler: Handler<I, O, E>,
  {
    inputs,
    ...execution
  }: Execution["Service"] & { readonly inputs: Arr.NonEmptyReadonlyArray<I> },
) {
  const limit = handler.batch?.maxSize ?? 1;

  if (
    !Number.isSafeInteger(limit) ||
    inputs.length < 1 ||
    inputs.length > limit ||
    execution.logicalCallIds.length !== inputs.length ||
    new Set(execution.logicalCallIds).size !== inputs.length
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
  // wait for additional inputs. TODO: distinguish partial provider failures.
  const run = handler.batch
    ? handler.run(inputs)
    : Effect.map(handler.run(inputs[0]), (value) => [value]);

  const outcome = yield* run.pipe(Effect.provideService(Execution, execution), Effect.result);

  if (Result.isSuccess(outcome) && outcome.success.length !== inputs.length) {
    return yield* Rejected.make({ reason: "WrongResultCount" });
  }

  return outcome;
});
