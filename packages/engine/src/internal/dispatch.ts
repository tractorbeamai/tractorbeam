import { Requirements } from "@tractorbeam/sdk/Fn";
import { EngineError } from "@tractorbeam/sdk/PipelineEngine";
import { schedule, Scheduler } from "@tractorbeam/sdk/Scheduler";
import type { PhysicalRpc } from "@tractorbeam/sdk/WorkerProtocol";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

export type Started = {
  physicalCallId: string;
  startedAt: number;
  completedAt?: undefined;
  result?: undefined;
};
export type Report = {
  physicalCallId: string;
  startedAt: number;
  completedAt: number;
  result: Result.Result<unknown, unknown> | undefined;
};

export type Update = { logicalCallId: string; attempt: number } & (
  | { report: Started; status: "running" }
  | { report: Report; status: "retrying" | undefined }
);

export type Progress = (updates: readonly Update[]) => Effect.Effect<void, EngineError>;

export type OnStart = (ids: readonly string[], start: Started) => Effect.Effect<void, EngineError>;

type Dispatch<P, E> = (
  rpc: P,
  inputs: readonly unknown[],
  logicalCallIds: readonly string[],
  attempt: number,
  started?: OnStart,
) => Effect.Effect<readonly Report[], E>;

// Keep final replies in input order even when retries regroup the failures.
export const retry = Effect.fnUntraced(function* <P extends Rpc.Any, E>(
  rpc: P,
  inputs: readonly unknown[],
  dispatch: Dispatch<P, E>,
  ids?: readonly string[],
  progress?: Progress,
  previous = 0,
) {
  const policy = Context.get(rpc.annotations, Requirements).retry;
  const cap = Duration.fromInputUnsafe(policy?.maxDelay ?? Duration.infinity);

  const delay = Duration.fromInputUnsafe(policy?.initialDelay ?? 0);
  const multiplier = policy?.multiplier ?? 2;

  const backoff = Schedule.exponential(
    Duration.times(delay, multiplier ** previous),
    multiplier,
  ).pipe(Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, cap))));

  const results: Report[] = [];

  let remaining = inputs.map((input, i) => ({
    input,
    logicalCallId: ids?.[i] ?? SecureRandom.uuidV4Unsafe(),
    index: i,
  }));

  let attempt = previous;

  if (previous > 0) {
    yield* Effect.sleep(Duration.min(Duration.times(delay, multiplier ** (previous - 1)), cap));
  }

  const round = Effect.gen(function* () {
    attempt++;

    const retrying = (report: Report) =>
      attempt < (policy?.maxAttempts ?? 1) && (!report.result || Result.isFailure(report.result));

    const ids = remaining.map((call) => call.logicalCallId);

    const reports = yield* dispatch(
      rpc,
      remaining.map((call) => call.input),
      ids,
      attempt,
      progress &&
        ((ids, report) =>
          progress(
            ids.map((logicalCallId) => ({ logicalCallId, report, attempt, status: "running" })),
          )),
    );

    if (progress) {
      yield* progress(
        reports.map((report, i) => ({
          logicalCallId: ids[i]!,
          report,
          attempt,
          status: retrying(report) ? "retrying" : undefined,
        })),
      );
    }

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
  batches: (
    rpc: PhysicalRpc,
    inputs: readonly unknown[],
  ) => Effect.Effect<readonly { calls: readonly number[] }[]>,
) {
  // Registration checks every declaration, so a miss is a deployment mistake.
  const lookup = (name: string) => {
    const rpc = rpcs.requests.get(name) as PhysicalRpc | undefined;
    return rpc ? Effect.succeed(rpc) : Effect.die(`Missing worker procedure: ${name}`);
  };

  const execute = Effect.fnUntraced(function* (
    rpc: PhysicalRpc,
    group: readonly { input: unknown; logicalCallId: string }[],
    previous: number,
    progress: Progress,
  ) {
    const assignments = yield* batches(
      rpc,
      group.map((call) => call.input),
    );

    yield* Effect.forEach(
      assignments,
      ({ calls }) =>
        retry(
          rpc,
          calls.map((i) => group[i]!.input),
          dispatch,
          calls.map((i) => group[i]!.logicalCallId),
          progress,
          previous,
        ),
      { concurrency: 16, discard: true },
    );
  });

  return { lookup, dispatch, execute };
}

// RpcTest skips wire codecs, so validate both sides of the erased boundary.
export const make = Effect.fnUntraced(function* <R extends Rpc.Any>(rpcs: RpcGroup.RpcGroup<R>) {
  const scheduler = yield* Scheduler;
  const typed = yield* RpcTest.makeClient(rpcs, { flatten: true });
  const client = typed as unknown as RpcClient.RpcClient.Flat<PhysicalRpc>;

  return from(
    rpcs,
    (rpc, inputs, ids, attempt, started) =>
      Effect.gen(function* () {
        const { resources, timeout } = Context.get(rpc.annotations, Requirements);

        if (resources?.length) {
          return yield* Effect.die("Resource admission requires an assignment queue");
        }

        const physicalCallId = SecureRandom.uuidV4Unsafe();

        const payload = yield* Schema.decodeUnknownEffect(rpc.payloadSchema)({
          physicalCallId,
          inputs,
          attempts: ids.map((logicalCallId) => ({ logicalCallId, attempt })),
        });

        const startedAt = yield* Clock.currentTimeMillis;

        if (started) {
          yield* started(ids, { physicalCallId, startedAt });
        }

        const call = client(rpc._tag, payload).pipe(
          Effect.flatMap(Schema.decodeEffect(rpc.successSchema)),
        );

        // The handler can interrupt itself. Await its exit in the owning fiber
        // so closing the engine still interrupts the wait and preserves the claim.
        const invocation = yield* Effect.forkChild(
          timeout === undefined
            ? call
            : call.pipe(
                Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.undefined }),
              ),
        );

        const exit = yield* Fiber.await(invocation);

        const reply =
          Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? undefined : yield* exit;

        const completedAt = yield* Clock.currentTimeMillis;

        return ids.map((_, i) => ({
          physicalCallId,
          startedAt,
          completedAt,
          result: reply?.[i],
        }));
      }).pipe(EngineError.refail),
    (rpc, inputs) => schedule(scheduler, inputs, Context.get(rpc.annotations, Requirements).batch),
  );
});
