import { Requirements } from "@tractorbeam/sdk/Fn";
import type { procedure } from "@tractorbeam/sdk/internal/procedure";
import { EngineError } from "@tractorbeam/sdk/PipelineEngine";
import { schedule, Scheduler } from "@tractorbeam/sdk/Scheduler";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";

type PhysicalRpc = ReturnType<typeof procedure>["rpc"];
type Miss = { target: string; arg: unknown; retain: boolean };
export type RecordedCall = {
  key: string;
  logicalCallId: string;
  retain: boolean;
  success: boolean;
  value: unknown;
};

type Dispatch = (
  rpc: PhysicalRpc,
  inputs: readonly unknown[],
  logicalCallIds: readonly string[],
  attempt: number,
) => Effect.Effect<readonly Result.Result<unknown, unknown>[], EngineError>;

// Only the dispatcher forms batches. The queue may split or reorder a wave
// according to shared capacity, so match outcomes by original input position.
export function from<R extends Rpc.Any>(rpcs: RpcGroup.RpcGroup<R>, dispatch: Dispatch) {
  const lookup = (name: string) => {
    const rpc = rpcs.requests.get(name) as PhysicalRpc | undefined;
    return rpc
      ? Effect.succeed(rpc)
      : Effect.fail(EngineError.make({ cause: `Missing worker procedure: ${name}` }));
  };

  const execute = Effect.fnUntraced(function* (misses: Map<string, Miss>) {
    const records: RecordedCall[] = [];

    for (const [name, group] of Map.groupBy(misses, ([, miss]) => miss.target)) {
      const rpc = yield* lookup(name);
      const inputs = group.map(([, miss]) => miss.arg);
      const ids = inputs.map(() => SecureRandom.uuidV4Unsafe());
      const results = yield* dispatch(rpc, inputs, ids, 1);
      const encodeFailure = Schema.encodeEffect(Schema.toCodecJson(rpc.successSchema.failure));

      for (const [index, result] of results.entries()) {
        const [key, { retain }] = group[index]!;

        records.push({
          key,
          logicalCallId: ids[index]!,
          retain,
          success: Result.isSuccess(result),
          value: Result.isSuccess(result) ? result.success : yield* encodeFailure(result.failure),
        });
      }
    }

    return records;
  });

  return { lookup, dispatch, execute };
}

// RpcTest skips wire codecs, so validate both sides of the erased boundary.
export function make<R extends Rpc.Any>(rpcs: RpcGroup.RpcGroup<R>) {
  return Effect.gen(function* () {
    const scheduler = yield* Scheduler;
    const typed = yield* RpcTest.makeClient(rpcs, { flatten: true });
    const client = typed as unknown as RpcClient.RpcClient.Flat<PhysicalRpc>;

    return from(rpcs, (rpc, inputs, logicalCallIds, attempt) =>
      Effect.gen(function* () {
        const { batch, resources } = Context.get(rpc.annotations, Requirements);

        if (resources?.length) {
          return yield* Effect.fail("Resource admission requires an assignment queue");
        }

        const assignments = yield* schedule(scheduler, inputs, batch);
        const results: Result.Result<unknown, unknown>[] = [];

        for (const { calls } of assignments) {
          const payload = yield* Schema.decodeUnknownEffect(rpc.payloadSchema)({
            inputs: calls.map((i) => inputs[i]),
            logicalCallIds: calls.map((i) => logicalCallIds[i]),
            physicalCallId: SecureRandom.uuidV4Unsafe(),
            attempt,
          });

          const reply = yield* client(rpc._tag, payload);
          const result = yield* Schema.decodeEffect(rpc.successSchema)(reply);

          for (const [position, index] of calls.entries()) {
            results[index] = Result.map(result, (values) => values[position]);
          }
        }

        return results;
      }).pipe(Effect.mapError((cause) => EngineError.make({ cause }))),
    );
  });
}
