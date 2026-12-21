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
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { Event } from "./execution.ts";
import { type ExecutionOptions, Requirements } from "./fn.ts";
import { EngineError } from "./pipelineEngine.ts";
import { schedule, Scheduler } from "./scheduler.ts";
import { type PhysicalRpc, Rejected, type Results } from "./workerProtocol.ts";

export const concurrency = 16;

export type Started = {
  physicalCallId: string;
  attempt: number;
  startedAt: number;
};
export type Report = Started & {
  completedAt: number;
  reply: Rpc.Success<PhysicalRpc>[number] | undefined;
};

export type Call = {
  logicalCallId: string;
  input: unknown;
  attempt: number;
  wait: boolean;
  results?: typeof Results.Type;
};

export function payload(physicalCallId: string, calls: Arr.NonEmptyReadonlyArray<Call>) {
  const results = calls.find((call) => call.results !== undefined)?.results;

  if (results && calls.length !== 1) {
    return Effect.fail(Rejected.make({ reason: "InvalidBatch" }));
  }

  return Effect.succeed({
    physicalCallId,
    attempts: Arr.map(calls, ({ logicalCallId, attempt }) => ({ logicalCallId, attempt })),
    inputs: Arr.map(calls, ({ input }) => input),
    ...(results && { results }),
  });
}

export type Update = Data.TaggedEnum.Value<Event, "Started" | "Replied">;

export type Progress = (updates: readonly Update[]) => Effect.Effect<void, EngineError>;

export type OnStart = (
  calls: readonly Call[],
  physicalCallId: string,
  startedAt: number,
) => Effect.Effect<void, EngineError>;

type Dispatch<P, E> = (
  rpc: P,
  calls: readonly Call[],
  started?: OnStart,
) => Effect.Effect<readonly Report[], E>;

type Batches<P> = (
  rpc: P,
  inputs: readonly unknown[],
) => Effect.Effect<readonly { calls: readonly number[] }[]>;

// Keep final replies in input order even when retries regroup the failures.
export const retry = Effect.fnUntraced(function* <P extends Rpc.Any, E>(
  rpc: P,
  calls: readonly Call[],
  dispatch: Dispatch<P, E>,
  progress?: Progress,
  batches?: Batches<P>,
  policy = Context.get(rpc.annotations, Requirements).retry,
) {
  const initial = Duration.toMillis(policy.initialDelay ?? 0);
  const cap = Duration.toMillis(policy.maxDelay ?? Duration.infinity);
  const results: Report[] = [];
  type Pending = { call: Call; index: number };

  // Schedule.exponential starts with the initial delay before attempt two.
  // Group by duration, not ordinal: capped retries and fresh work may be ready together.
  const delay = ({ call: { wait, attempt } }: Pending) =>
    wait && attempt > 1 ? Math.min(cap, initial * (policy.multiplier ?? 2) ** (attempt - 2)) : 0;

  const started: OnStart | undefined =
    progress &&
    ((items, physicalCallId, startedAt) =>
      progress(
        items.map(({ logicalCallId, attempt }) =>
          Event.Started({ logicalCallId, report: { physicalCallId, startedAt, attempt } }),
        ),
      ));

  const send = Effect.fnUntraced(function* (
    ready: Pending[],
  ): Effect.fn.Return<void, E | EngineError> {
    const reports = yield* dispatch(
      rpc,
      ready.map(({ call }) => call),
      started,
    );

    const remaining: Pending[] = [];

    const replies = reports.map((report, i) => {
      const { call, index } = ready[i]!;
      const { attempt, reply } = report;

      const retry =
        attempt < policy.maxAttempts && (!reply || Predicate.isTagged(reply, "Failure"));

      if (retry) {
        remaining.push({ call: { ...call, attempt: attempt + 1, wait: true }, index });
      } else {
        results[index] = report;
      }

      return Event.Replied({ logicalCallId: call.logicalCallId, report, retry });
    });

    if (progress) {
      yield* progress(replies);
    }

    if (remaining.length) {
      yield* round(remaining);
    }
  });

  const round = (pending: Pending[]): Effect.Effect<void, E | EngineError> =>
    Effect.forEach(
      Map.groupBy(pending, delay)
        .entries()
        .toArray()
        .sort(([a], [b]) => a - b),
      ([ms, ready]) =>
        Effect.gen(function* () {
          if (ms > 0) {
            yield* Effect.sleep(ms);
          }

          // Assignment queues admit the whole wave. Only Acquire knows capacity.
          if (!batches) {
            return yield* send(ready);
          }

          const assignments = yield* batches(
            rpc,
            ready.map(({ call }) => call.input),
          );

          yield* Effect.forEach(assignments, ({ calls }) => send(calls.map((i) => ready[i]!)), {
            concurrency,
            discard: true,
          });
        }),
      { concurrency, discard: true },
    );

  yield* round(calls.map((call, index) => ({ call, index })));

  return results;
});

// The local scheduler forms batches before dispatch. The assignment queue
// accepts a whole wave and forms batches when a worker acquires work.
export function from<R extends Rpc.Any>(
  rpcs: RpcGroup.RpcGroup<R>,
  dispatch: Dispatch<PhysicalRpc, EngineError>,
  batches?: Batches<PhysicalRpc>,
) {
  // Registration checks every declaration, so a miss is a deployment mistake.
  const lookup = (name: string) => {
    const rpc = rpcs.requests.get(name) as PhysicalRpc | undefined;
    return rpc
      ? Effect.succeed(rpc)
      : Effect.die(`Missing implementation for function or outbox: ${name}`);
  };

  const execute = (
    rpc: PhysicalRpc,
    group: readonly Call[],
    progress: Progress,
    policy?: ExecutionOptions["retry"],
  ) => Effect.asVoid(retry(rpc, group, dispatch, progress, batches, policy));

  return { lookup, execute };
}

// RpcTest skips wire codecs, so validate both sides of the erased boundary.
export const make = Effect.fnUntraced(function* <R extends Rpc.Any>(
  rpcs: RpcGroup.RpcGroup<R>,
  typed: RpcClient.RpcClient.Flat<R, RpcClientError.RpcClientError>,
) {
  const scheduler = yield* Scheduler;

  const client = typed as unknown as RpcClient.RpcClient.Flat<
    PhysicalRpc,
    RpcClientError.RpcClientError
  >;

  return from(
    rpcs,
    (rpc, calls, started) =>
      Effect.gen(function* () {
        const { resources, timeout } = Context.get(rpc.annotations, Requirements);

        if (resources?.length) {
          return yield* Effect.die("Resource admission requires an assignment queue");
        }

        const physicalCallId = SecureRandom.uuidV4Unsafe();

        if (!Arr.isReadonlyArrayNonEmpty(calls)) {
          return [];
        }

        const request = yield* payload(physicalCallId, calls);
        const input = yield* Schema.decodeEffect(rpc.payloadSchema)(request);

        const startedAt = yield* Clock.currentTimeMillis;

        if (started) {
          yield* started(calls, physicalCallId, startedAt);
        }

        const call = client(rpc._tag, input).pipe(
          Effect.flatMap(Schema.decodeEffect(rpc.successSchema)),
          Effect.filterOrFail(
            (replies) => replies.length === calls.length,
            () => Rejected.make({ reason: "WrongResultCount" }),
          ),
          // HTTP DecodeError means reading the body failed. RPC parsing happens
          // afterwards, so malformed replies still surface as protocol errors.
          Effect.catchTag("RpcClientError", (error) =>
            Predicate.isTagged(error.reason, "HttpError") &&
            (error.reason.kind === "TransportError" || error.reason.kind === "DecodeError")
              ? Effect.undefined
              : Effect.fail(error),
          ),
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

        return calls.map(({ attempt }, i) => ({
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
