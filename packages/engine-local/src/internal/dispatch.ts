import { Requirements } from "@tractorbeam/sdk/Fn";
import { EngineError } from "@tractorbeam/sdk/PipelineEngine";
import { schedule, Scheduler } from "@tractorbeam/sdk/Scheduler";
import type { PhysicalRpc, Results } from "@tractorbeam/sdk/WorkerProtocol";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Pull from "effect/Pull";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { Event } from "./execution.ts";

export type Started = {
  physicalCallId: string;
  attempt: number;
  startedAt: number;
  completedAt?: undefined;
  reply?: undefined;
};
export type Report = {
  physicalCallId: string;
  attempt: number;
  startedAt: number;
  completedAt: number;
  reply: Rpc.Success<PhysicalRpc>[number] | undefined;
};

export type Call = {
  logicalCallId: string;
  input: unknown;
  results?: typeof Results.Type;
};

export function payload(
  physicalCallId: string,
  calls: Arr.NonEmptyReadonlyArray<Call>,
  attempt: number,
) {
  // Only single-input handlers can request children.
  const results = calls.length === 1 ? calls[0].results : undefined;
  return {
    physicalCallId,
    attempts: Arr.map(calls, ({ logicalCallId }) => ({ logicalCallId, attempt })),
    inputs: Arr.map(calls, ({ input }) => input),
    ...(results && { results }),
  };
}

export type Update = Data.TaggedEnum.Value<Event, "Started" | "Replied">;

export type Progress = (updates: readonly Update[]) => Effect.Effect<void, EngineError>;

export type OnStart = (ids: readonly string[], start: Started) => Effect.Effect<void, EngineError>;

type Dispatch<P, E> = (
  rpc: P,
  calls: readonly Call[],
  attempt: number,
  started?: OnStart,
) => Effect.Effect<readonly Report[], E>;

// The delay a schedule gives after this many attempts, replayed from the start
// so a restart waits as long as an uninterrupted run would. Copied from
// effect/persistence/PersistedQueue, which does not export it.
const retryDelay = Effect.fnUntraced(function* (
  schedule: Schedule.Schedule<Duration.Duration>,
  attempts: number,
) {
  const step = yield* Schedule.toStep(schedule);
  let now = 0;
  let delay = Duration.zero;

  for (let i = 0; i < attempts; i++) {
    const result = yield* Pull.catchDone(step(now, i + 1), () => Effect.undefined);

    // A finished schedule keeps its final delay.
    if (result === undefined) {
      break;
    }

    delay = result[1];
    now += Duration.toMillis(delay);
  }

  return delay;
});

// Keep final replies in input order even when retries regroup the failures.
export const retry = Effect.fnUntraced(function* <P extends Rpc.Any, E>(
  rpc: P,
  calls: readonly Call[],
  dispatch: Dispatch<P, E>,
  progress?: Progress,
  last?: Started | Report,
) {
  const suspended = Predicate.isTagged(last?.reply, "Suspended");
  let attempt = suspended ? last.attempt : (last?.attempt ?? 0) + 1;
  const policy = Context.get(rpc.annotations, Requirements).retry;
  const cap = Duration.fromInputUnsafe(policy?.maxDelay ?? Duration.infinity);

  const backoff = Schedule.exponential(policy?.initialDelay ?? 0, policy?.multiplier ?? 2).pipe(
    Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, cap))),
  );

  const results: Report[] = [];

  let remaining = calls.map((call, index) => ({ call, index }));

  // Every attempt after the first waits out the backoff for the attempts before
  // it, including the first one after a restart. Resuming a suspension does not.
  let wait = last !== undefined && !suspended;

  const round = Effect.gen(function* () {
    if (wait) {
      const delay = yield* retryDelay(backoff, attempt - 1);
      yield* Effect.sleep(delay);
    }

    wait = true;

    const retrying = ({ reply }: Report) =>
      attempt < (policy?.maxAttempts ?? 1) && (!reply || Predicate.isTagged(reply, "Failure"));

    const reports = yield* dispatch(
      rpc,
      remaining.map(({ call }) => call),
      attempt,
      progress &&
        ((ids, report) =>
          progress(ids.map((logicalCallId) => Event.Started({ logicalCallId, report })))),
    );

    if (progress) {
      yield* progress(
        reports.map((report, i) =>
          Event.Replied({
            logicalCallId: remaining[i]!.call.logicalCallId,
            report,
            retry: retrying(report),
          }),
        ),
      );
    }

    remaining = remaining.filter((call, position) => {
      const report = reports[position]!;
      results[call.index] = report;
      return retrying(report);
    });

    attempt++;
  });

  yield* Effect.repeat(round, { until: () => remaining.length === 0 });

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
    group: readonly Call[],
    last: Started | Report | undefined,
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
          calls.map((i) => group[i]!),
          dispatch,
          progress,
          last,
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
    (rpc, calls, attempt, started) =>
      Effect.gen(function* () {
        const { resources, timeout } = Context.get(rpc.annotations, Requirements);

        if (resources?.length) {
          return yield* Effect.die("Resource admission requires an assignment queue");
        }

        const physicalCallId = SecureRandom.uuidV4Unsafe();

        if (!Arr.isReadonlyArrayNonEmpty(calls)) {
          return [];
        }

        const input = yield* Schema.decodeEffect(rpc.payloadSchema)(
          payload(physicalCallId, calls, attempt),
        );

        const startedAt = yield* Clock.currentTimeMillis;

        if (started) {
          yield* started(
            calls.map((call) => call.logicalCallId),
            { physicalCallId, startedAt, attempt },
          );
        }

        const call = client(rpc._tag, input).pipe(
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

        const response =
          Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? undefined : yield* exit;

        const completedAt = yield* Clock.currentTimeMillis;

        return calls.map((_, i) => ({
          physicalCallId,
          attempt,
          startedAt,
          completedAt,
          reply: response?.[i],
        }));
      }).pipe(EngineError.refail),
    (rpc, inputs) => schedule(scheduler, inputs, Context.get(rpc.annotations, Requirements).batch),
  );
});
