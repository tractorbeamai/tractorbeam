import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { Execution } from "../Execution.ts";
import type { Handler } from "../Fn.ts";

// One RPC represents one physical invocation. The engine retains the ordered
// mapping to logical calls, even if a retry splits the batch across workers.
const Rejected = Schema.TaggedStruct("Rejected", {
  reason: Schema.Literals(["InvalidBatch", "WrongResultCount"]),
});

export function procedure<const N extends string, I extends Schema.Top, O, E, R>(
  name: N,
  fn: {
    input: I;
    output: Schema.Schema<O>;
    error: Schema.Schema<E>;
  },
  implementation: Effect.Effect<Handler<I["Type"], O, E>, never, R>,
) {
  // The engine sends domain values. Input transformations (e.g. parsing an
  // inbox envelope) must not run again when the transport decodes the request.
  const rpc = Rpc.make(name, {
    payload: {
      executionId: Schema.String,
      attempt: Schema.Int.check(Schema.isGreaterThan(0)),
      inputs: fn.input.pipe(Schema.toType, Schema.NonEmptyArray),
    },
    success: Schema.Result(fn.output.pipe(Schema.toType, Schema.Array), Schema.toType(fn.error)),
    error: Rejected,
  });

  // Push calls this via RpcServer. A pull runner can pass the same decoded
  // assignment directly, without manufacturing RPC request IDs or headers.
  const execute = (assignment: Rpc.Payload<typeof rpc>) =>
    Effect.flatMap(implementation, (handler) => executeBatch(handler, assignment));

  return { rpc, execute };
}

export function executeBatch<I, O, E>(
  handler: Handler<I, O, E>,
  {
    inputs,
    executionId,
    attempt,
  }: Execution["Service"] & { readonly inputs: Arr.NonEmptyReadonlyArray<I> },
) {
  return Effect.gen(function* () {
    const limit = handler.batch?.maxSize ?? 1;

    if (!Number.isSafeInteger(limit) || inputs.length < 1 || inputs.length > limit) {
      return yield* Effect.fail(Rejected.make({ reason: "InvalidBatch" }));
    }

    const key = handler.batch?.key;

    if (key && inputs.length > 1) {
      const group = key(inputs[0]);

      if (inputs.slice(1).some((input) => !Equal.equals(group, key(input)))) {
        return yield* Effect.fail(Rejected.make({ reason: "InvalidBatch" }));
      }
    }

    // The engine chooses the batch. A worker must never split, reorder or
    // wait for additional inputs. TODO: distinguish partial provider failures.
    const run = handler.batch
      ? handler.run(inputs)
      : Effect.map(handler.run(inputs[0]), (value) => [value]);

    const outcome = yield* run.pipe(
      Effect.provideService(Execution, { executionId, attempt }),
      Effect.result,
    );

    if (Result.isSuccess(outcome) && outcome.success.length !== inputs.length) {
      return yield* Effect.fail(Rejected.make({ reason: "WrongResultCount" }));
    }

    return outcome;
  });
}
