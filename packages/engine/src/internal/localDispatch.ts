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

export type Demand = { target: string; input: unknown; key: string };

export type Report = {
  physicalCallId: string;
  startedAt: number;
  completedAt?: number;
  result: Result.Result<unknown, unknown> | undefined;
};
export type RecordedCall = Demand & {
  logicalCallId: string;
  retain: boolean;
  attempts: readonly Report[];
  status?: "queued" | "running" | "retrying";
};

type Progress = (
  ids: readonly string[],
  reports: readonly Report[],
) => Effect.Effect<void, EngineError>;

type Dispatch<P, E> = (
  rpc: P,
  inputs: readonly unknown[],
  logicalCallIds: readonly string[],
  attempt: number,
  progress?: Progress,
) => Effect.Effect<readonly Report[], E>;

// Keep final replies in input order even when retries regroup the failures.
export const retry = Effect.fnUntraced(function* <P extends Rpc.Any, E>(
  rpc: P,
  inputs: readonly unknown[],
  dispatch: Dispatch<P, E>,
  ids?: readonly string[],
  progress?: (
    ids: readonly string[],
    reports: readonly Report[],
    retrying: (report: Report) => boolean,
  ) => Effect.Effect<void, EngineError>,
) {
  const policy = Context.get(rpc.annotations, Requirements).retry;
  const cap = Duration.fromInputUnsafe(policy?.maxDelay ?? Duration.infinity);

  const backoff = Schedule.exponential(policy?.initialDelay ?? 0, policy?.multiplier).pipe(
    Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, cap))),
  );

  const results: Report[] = [];

  let remaining = inputs.map((input, i) => ({
    input,
    logicalCallId: ids?.[i] ?? SecureRandom.uuidV4Unsafe(),
    index: i,
  }));

  let attempt = 0;

  const round = Effect.gen(function* () {
    attempt++;

    const retrying = (report: Report) =>
      attempt < (policy?.maxAttempts ?? 1) && (!report.result || Result.isFailure(report.result));

    const reports = yield* dispatch(
      rpc,
      remaining.map((call) => call.input),
      remaining.map((call) => call.logicalCallId),
      attempt,
      progress && ((ids, reports) => progress(ids, reports, retrying)),
    );

    remaining = remaining.filter((call, position) => {
      const report = reports[position]!;
      results[call.index] = report;
      return retrying(report);
    });
  });

  yield* Effect.repeat(round, {
    until: () => remaining.length === 0,
    schedule: backoff,
  });

  return results;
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

  const execute = Effect.fnUntraced(function* (
    calls: readonly RecordedCall[],
    publish: (updates: readonly RecordedCall[]) => Effect.Effect<void, EngineError>,
  ) {
    for (const [name, group] of Map.groupBy(calls, (call) => call.target)) {
      const rpc = yield* lookup(name);
      const byId = new Map(group.map((call) => [call.logicalCallId, call]));

      const encodeFailure = Schema.encodeEffect(
        Schema.toCodecJson(rpc.successSchema.value.failure),
      );

      const progress = Effect.fnUntraced(function* (
        ids: readonly string[],
        reports: readonly Report[],
        retrying: (report: Report) => boolean,
      ) {
        const updates: RecordedCall[] = [];

        for (const [i, raw] of reports.entries()) {
          const call = byId.get(ids[i]!)!;

          let report = raw;

          if (raw.result && Result.isFailure(raw.result)) {
            const failure = yield* encodeFailure(raw.result.failure).pipe(EngineError.refail);
            report = { ...raw, result: Result.fail(failure) };
          }

          const updated: RecordedCall = {
            ...call,
            attempts: [...call.attempts, report],
            status: retrying(report) ? "retrying" : undefined,
          };

          if (report.completedAt === undefined) {
            updated.status = "running";
          } else {
            byId.set(call.logicalCallId, updated);
          }

          updates.push(updated);
        }

        yield* publish(updates);
      });

      yield* retry(
        rpc,
        group.map((call) => call.input),
        dispatch,
        group.map((call) => call.logicalCallId),
        progress,
      );
    }
  });

  return { lookup, dispatch, execute };
}

// RpcTest skips wire codecs, so validate both sides of the erased boundary.
export const make = Effect.fnUntraced(function* <R extends Rpc.Any>(rpcs: RpcGroup.RpcGroup<R>) {
  const scheduler = yield* Scheduler;
  const typed = yield* RpcTest.makeClient(rpcs, { flatten: true });
  const client = typed as unknown as RpcClient.RpcClient.Flat<PhysicalRpc>;

  return from(rpcs, (rpc, inputs, logicalCallIds, attempt, progress) =>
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

        const ids = calls.map((i) => logicalCallIds[i]!);

        if (progress) {
          yield* progress(
            ids,
            ids.map(() => ({ physicalCallId, startedAt, result: undefined })),
          );
        }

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

        if (progress) {
          yield* progress(
            ids,
            calls.map((i) => results[i]!),
          );
        }
      }

      return results;
    }).pipe(EngineError.refail),
  );
});
