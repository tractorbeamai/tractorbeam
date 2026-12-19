import { Requirements } from "@tractorbeam/sdk/Fn";
import { EngineError } from "@tractorbeam/sdk/PipelineEngine";
import { schedule, Scheduler } from "@tractorbeam/sdk/Scheduler";
import type { PhysicalRpc } from "@tractorbeam/sdk/WorkerProtocol";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

type Miss = { target: string; arg: unknown; retain: boolean };
export type Report = {
  physicalCallId: string;
  startedAt: number;
  completedAt: number;
  result: Result.Result<unknown, unknown> | undefined;
};
export type RecordedCall = {
  key: string;
  target: string;
  input: unknown;
  logicalCallId: string;
  retain: boolean;
  attempts: readonly Report[];
};

type Dispatch<P, E> = (
  rpc: P,
  inputs: readonly unknown[],
  logicalCallIds: readonly string[],
  attempt: number,
) => Effect.Effect<readonly Report[], E>;

// All calls in a round have the same remaining budget. Keep their histories
// in input order even when retries change physical batch boundaries.
export const retry = Effect.fnUntraced(function* <P extends Rpc.Any, E>(
  rpc: P,
  inputs: readonly unknown[],
  dispatch: Dispatch<P, E>,
) {
  const policy = Context.get(rpc.annotations, Requirements).retry;
  const cap = Duration.fromInputUnsafe(policy?.maxDelay ?? Duration.infinity);

  const backoff = Schedule.exponential(policy?.initialDelay ?? 0, policy?.multiplier).pipe(
    Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, cap))),
  );

  const calls = inputs.map((input) => ({
    input,
    logicalCallId: SecureRandom.uuidV4Unsafe(),
    attempts: [] as Report[],
  }));

  let remaining = calls;
  let attempt = 1;

  const round = Effect.gen(function* () {
    const reports = yield* dispatch(
      rpc,
      remaining.map((call) => call.input),
      remaining.map((call) => call.logicalCallId),
      attempt++,
    );

    remaining = remaining.filter((call, position) => {
      const report = reports[position]!;
      call.attempts.push(report);
      return !report.result || Result.isFailure(report.result);
    });
  });

  yield* Effect.repeat(round, {
    times: (policy?.maxAttempts ?? 1) - 1,
    until: () => remaining.length === 0,
    schedule: backoff,
  });

  return calls;
});

// Only the dispatcher forms batches. The queue may split or reorder a wave
// according to shared capacity, so match outcomes by original input position.
export function from<R extends Rpc.Any>(
  rpcs: RpcGroup.RpcGroup<R>,
  dispatch: Dispatch<PhysicalRpc, EngineError>,
) {
  // Registration checks every declaration, so a miss is a deployment mistake.
  const lookup = (name: string) => {
    const rpc = rpcs.requests.get(name) as PhysicalRpc | undefined;
    return rpc ? Effect.succeed(rpc) : Effect.die(`Missing worker procedure: ${name}`);
  };

  const execute = Effect.fnUntraced(function* (misses: Map<string, Miss>) {
    const records: RecordedCall[] = [];

    for (const [name, group] of Map.groupBy(misses, ([, miss]) => miss.target)) {
      const rpc = yield* lookup(name);
      const inputs = group.map(([, miss]) => miss.arg);
      const calls = yield* retry(rpc, inputs, dispatch);

      const encodeFailure = Schema.encodeEffect(
        Schema.toCodecJson(rpc.successSchema.value.failure),
      );

      for (const [index, call] of calls.entries()) {
        const [key, { retain }] = group[index]!;

        for (const report of call.attempts) {
          if (report.result && Result.isFailure(report.result)) {
            const failure = yield* encodeFailure(report.result.failure);
            report.result = Result.fail(failure);
          }
        }

        records.push({ ...call, key, target: name, retain });
      }
    }

    return records;
  });

  return { lookup, dispatch, execute };
}

// RpcTest skips wire codecs, so validate both sides of the erased boundary.
export const make = Effect.fnUntraced(function* <R extends Rpc.Any>(rpcs: RpcGroup.RpcGroup<R>) {
  const scheduler = yield* Scheduler;
  const typed = yield* RpcTest.makeClient(rpcs, { flatten: true });
  const client = typed as unknown as RpcClient.RpcClient.Flat<PhysicalRpc>;

  return from(rpcs, (rpc, inputs, logicalCallIds, attempt) =>
    Effect.gen(function* () {
      const { batch, resources, timeout } = Context.get(rpc.annotations, Requirements);

      if (resources?.length) {
        return yield* Effect.die("Resource admission requires an assignment queue");
      }

      const assignments = yield* schedule(scheduler, inputs, batch);
      const results: Report[] = [];

      for (const { calls } of assignments) {
        const physicalCallId = SecureRandom.uuidV4Unsafe();

        const payload = yield* Schema.decodeUnknownEffect(rpc.payloadSchema)({
          physicalCallId,
          inputs: calls.map((i) => inputs[i]),
          attempts: calls.map((i) => ({ logicalCallId: logicalCallIds[i], attempt })),
        });

        const startedAt = yield* Clock.currentTimeMillis;

        const call = client(rpc._tag, payload).pipe(
          Effect.flatMap(Schema.decodeEffect(rpc.successSchema)),
        );

        const reply = yield* timeout === undefined
          ? call
          : call.pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.undefined }));

        const completedAt = yield* Clock.currentTimeMillis;

        for (const [position, index] of calls.entries()) {
          results[index] = { physicalCallId, startedAt, completedAt, result: reply?.[position] };
        }
      }

      return results;
    }).pipe(EngineError.refail),
  );
});
