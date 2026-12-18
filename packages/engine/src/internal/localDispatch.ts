import { Requirements } from "@tractorbeam/sdk/Fn";
import type { procedure } from "@tractorbeam/sdk/internal/procedure";
import { EngineError } from "@tractorbeam/sdk/PipelineEngine";
import { schedule, Scheduler } from "@tractorbeam/sdk/scheduling/Scheduler";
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

// The reference engine places every assignment on one in-process worker.
// RpcTest skips wire codecs, so validate both sides of the erased boundary.
export function make<R extends Rpc.Any>(rpcs: RpcGroup.RpcGroup<R>) {
  return Effect.gen(function* () {
    const scheduler = yield* Scheduler;
    const typed = yield* RpcTest.makeClient(rpcs, { flatten: true });
    const client = typed as unknown as RpcClient.RpcClient.Flat<PhysicalRpc>;

    const lookup = (name: string) => {
      const rpc = rpcs.requests.get(name) as PhysicalRpc | undefined;
      return rpc
        ? Effect.succeed(rpc)
        : Effect.fail(EngineError.make({ cause: `Missing worker procedure: ${name}` }));
    };

    const dispatch = Effect.fnUntraced(function* (
      rpc: PhysicalRpc,
      inputs: unknown[],
      logicalCallIds: string[],
      attempt: number,
    ) {
      const payload = yield* Schema.decodeUnknownEffect(rpc.payloadSchema)({
        inputs,
        logicalCallIds,
        physicalCallId: SecureRandom.uuidV4Unsafe(),
        attempt,
      });

      const result = yield* client(rpc._tag, payload);
      return yield* Schema.decodeEffect(rpc.successSchema)(result);
    });

    const execute = Effect.fnUntraced(function* (misses: Map<string, Miss>) {
      const records: RecordedCall[] = [];

      for (const [name, group] of Map.groupBy(misses, ([, miss]) => miss.target)) {
        const rpc = yield* lookup(name);
        const { batch, resources } = Context.get(rpc.annotations, Requirements);

        if (resources?.length) {
          return yield* Effect.fail(
            EngineError.make({ cause: "Resource admission requires an assignment queue" }),
          );
        }

        const inputs = group.map(([, miss]) => miss.arg);
        const assignments = yield* schedule(scheduler, inputs, batch);

        for (const { calls } of assignments) {
          const ids = calls.map(() => SecureRandom.uuidV4Unsafe());

          const result = yield* dispatch(
            rpc,
            calls.map((i) => inputs[i]),
            ids,
            1,
          );

          const failure = Result.isFailure(result)
            ? yield* Schema.encodeEffect(Schema.toCodecJson(rpc.successSchema.failure))(
                result.failure,
              )
            : undefined;

          for (const [position, index] of calls.entries()) {
            const [key, { retain }] = group[index]!;

            records.push({
              key,
              logicalCallId: ids[position]!,
              retain,
              success: Result.isSuccess(result),
              value: Result.isSuccess(result) ? result.success[position] : failure,
            });
          }
        }
      }

      return records;
    });

    return { lookup, dispatch, execute };
  });
}
