import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as Schema from "effect/Schema";

import { Event } from "./execution.ts";
import { type ExecutionOptions, Requirements } from "./fn.ts";
import { EngineError } from "./pipelineEngine.ts";
import { type PhysicalRpc, Rejected, type Results } from "./workerProtocol.ts";

export const concurrency = 16;
export type Started = { physicalCallId: string; attempt: number; startedAt: number };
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
export type Policy = NonNullable<ExecutionOptions["retry"]>;

export const delay =
  (policy: Policy) =>
  ({ wait, attempt }: Call) =>
    wait && attempt > 1
      ? Math.min(
          Duration.toMillis(policy.maxDelay ?? Duration.infinity),
          Duration.toMillis(policy.initialDelay ?? 0) * (policy.multiplier ?? 2) ** (attempt - 2),
        )
      : 0;

export function replied(logicalCallId: string, report: Report, maxAttempts: number) {
  const retry =
    report.attempt < maxAttempts && (!report.reply || Predicate.isTagged(report.reply, "Failure"));

  return Event.Replied({ logicalCallId, report, retry });
}

// Standalone submissions have no pipeline history to drive the next attempt.
export const retry = Effect.fnUntraced(function* <P extends Rpc.Any, E>(
  rpc: P,
  calls: readonly Call[],
  dispatch: (
    rpc: P,
    calls: readonly Call[],
    started?: (calls: readonly Call[], id: string, at: number) => Effect.Effect<void, EngineError>,
  ) => Effect.Effect<readonly Report[], E>,
  progress?: (updates: readonly Update[]) => Effect.Effect<void, EngineError>,
) {
  const policy = Context.get(rpc.annotations, Requirements).retry;
  const results: Report[] = [];
  let pending = calls.map((call, index) => ({ call, index }));

  while (pending.length) {
    const ready = pending;
    pending = [];
    const ms = delay(policy)(ready[0]!.call);

    if (ms > 0) {
      yield* Effect.sleep(ms);
    }

    const reports = yield* dispatch(
      rpc,
      ready.map(({ call }) => call),
      (items, physicalCallId, startedAt) =>
        progress?.(
          items.map(({ logicalCallId, attempt }) =>
            Event.Started({ logicalCallId, report: { physicalCallId, startedAt, attempt } }),
          ),
        ) ?? Effect.void,
    );

    const replies = reports.map((report, i) => {
      const { call, index } = ready[i]!;
      const event = replied(call.logicalCallId, report, policy.maxAttempts);

      if (event.retry) {
        pending.push({ call: { ...call, attempt: report.attempt + 1, wait: true }, index });
      } else {
        results[index] = report;
      }

      return event;
    });

    if (progress) {
      yield* progress(replies);
    }
  }

  return results;
});

// Both direct placements invoke an already authorized call. RpcTest skips wire codecs.
export function make<R extends Rpc.Any>(
  typed: RpcClient.RpcClient.Flat<R, RpcClientError.RpcClientError>,
) {
  const client = typed as unknown as RpcClient.RpcClient.Flat<
    PhysicalRpc,
    RpcClientError.RpcClientError
  >;

  return Effect.fnUntraced(function* (rpc: PhysicalRpc, input: Rpc.Payload<PhysicalRpc>) {
    const { timeout } = Context.get(rpc.annotations, Requirements);

    const call = client(rpc._tag, input).pipe(
      Effect.flatMap(Schema.decodeEffect(rpc.successSchema)),
      Effect.filterOrFail(
        (replies) => replies.length === input.inputs.length,
        () => Rejected.make({ reason: "WrongResultCount" }),
      ),
      // A dropped response body is uncertain. Malformed RPC data is a protocol error.
      Effect.catchTag("RpcClientError", (error) =>
        Predicate.isTagged(error.reason, "HttpError") &&
        (error.reason.kind === "TransportError" || error.reason.kind === "DecodeError")
          ? Effect.undefined
          : Effect.fail(error),
      ),
    );

    const invocation = yield* Effect.forkChild(
      timeout === undefined
        ? call
        : call.pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.undefined })),
    );

    const exit = yield* Fiber.await(invocation);
    return Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? undefined : yield* exit;
  }, EngineError.refail);
}
