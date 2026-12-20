import type * as Fn from "@tractorbeam/sdk/Fn";
import type { Call } from "@tractorbeam/sdk/WorkerProtocol";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type * as Dispatch from "./dispatch.ts";

export type RecordedCall = {
  functionId: string;
  input: unknown;
  key: string;
  since: number | undefined;
  retain: boolean;
  logicalCallId: string;
  attempts: readonly (Dispatch.Started | Dispatch.Report)[];
  dependencies?: readonly (typeof Call.Type & {
    childLogicalCallId: string;
    physicalCallId: string;
  })[];
  status: Status;
};

// A suspension ends a physical invocation but leaves its attempt open.
export type Status = "queued" | "running" | "suspended" | "retrying" | "settled";

export function result(call: RecordedCall) {
  const reply = call.attempts.at(-1)?.reply;
  return call.status === "settled" && reply?._tag !== "Suspended" ? reply : undefined;
}

// The dispatcher owns the retry policy, so a reply says whether another attempt follows.
export type Event = Data.TaggedEnum<{
  Started: {
    readonly logicalCallId: string;
    readonly report: Dispatch.Started;
  };
  Replied: {
    readonly logicalCallId: string;
    readonly report: Dispatch.Report;
    readonly retry: boolean;
  };
  Abandoned: {};
  Resumed: { readonly budget: number };
}>;

export const Event = Data.taggedEnum<Event>();

// A start and a reply describe the same attempt. Retry numbers are one-based.
export function transition(call: RecordedCall, event: Event): RecordedCall {
  if (call.status === "settled") {
    return call;
  }

  const to = (status: Status, attempts = call.attempts): RecordedCall => ({
    ...call,
    status,
    attempts,
  });

  return Event.$match(event, {
    Started: ({ report }) => to("running", [...call.attempts, report]),
    Replied: ({ report, retry }) => {
      const status = retry ? "retrying" : "settled";
      return to(report.reply?._tag === "Suspended" ? "suspended" : status, [
        ...call.attempts.slice(0, -1),
        report,
      ]);
    },
    Abandoned: () => to("settled"),
    Resumed: ({ budget }) =>
      call.status === "suspended"
        ? call
        : to((call.attempts.at(-1)?.attempt ?? 0) < budget ? "queued" : "settled"),
  });
}

export function record(fn: Fn.Logical) {
  const encode = fn.error.pipe(Schema.toType, Schema.toCodecJson, Schema.encodeEffect);
  return Effect.fnUntraced(function* (call: RecordedCall, update: Dispatch.Update) {
    const { reply } = update.report;

    if (Event.$is("Replied")(update) && reply?._tag === "Failure") {
      const failure = yield* encode(reply.failure);
      return transition(call, {
        ...update,
        report: { ...update.report, reply: Result.fail(failure) },
      });
    }

    return transition(call, update);
  });
}

// Several logical calls can share one physical invocation. Project the
// public relations together so they agree on running and uncertain attempts.
export const inspect = Effect.fnUntraced(function* (
  fn: Fn.Logical,
  history: Iterable<RecordedCall>,
  eligible: (call: RecordedCall) => boolean,
  sources: Map<string, readonly unknown[]>,
) {
  const logical = [];
  const physical = new Map<string, unknown>();
  const attempts = [];
  const dependencies = [];
  const decode = fn.error.pipe(Schema.toType, Schema.toCodecJson, Schema.decodeUnknownEffect);

  for (const call of history) {
    if (call.functionId !== fn.id) {
      continue;
    }

    let outcome = Option.none<Result.Result<unknown, unknown>>();

    for (const { physicalCallId, childLogicalCallId, functionId } of call.dependencies ?? []) {
      dependencies.push({
        parentLogicalCallId: call.logicalCallId,
        physicalCallId,
        childLogicalCallId,
        functionId,
      });
    }

    for (const [i, report] of call.attempts.entries()) {
      const { physicalCallId, reply, attempt } = report;

      if (reply?._tag === "Failure") {
        const failure = yield* decode(reply.failure);
        outcome = Option.some(Result.fail(failure));
      } else {
        outcome = reply?._tag === "Success" ? Option.some(reply) : Option.none();
      }

      attempts.push({
        logicalCallId: call.logicalCallId,
        physicalCallId,
        attempt,
        result: outcome,
      });

      const running = call.status === "running" && i === call.attempts.length - 1;
      const settled = reply ? "completed" : "indeterminate";

      physical.set(physicalCallId, {
        physicalCallId,
        status: running ? "running" : settled,
        authorizedAt: DateTime.makeUnsafe(report.startedAt),
        completedAt: reply ? Option.some(DateTime.makeUnsafe(report.completedAt)) : Option.none(),
      });
    }

    logical.push({
      logicalCallId: call.logicalCallId,
      input: call.input,
      memoKey: call.key,
      isEligibleMemoTarget: eligible(call),
      outcome: call.status === "settled" ? outcome : Option.none(),
      status:
        call.status === "settled"
          ? Option.match(outcome, {
              onNone: () => "indeterminate",
              onSome: (result) => (Result.isSuccess(result) ? "succeeded" : "failed"),
            })
          : call.status,
    });
  }

  sources.set(fn.logicalCalls.id, logical);
  sources.set(fn.physicalCalls.id, [...physical.values()]);
  sources.set(fn.attempts.id, attempts);
  sources.set(fn.dependencies.id, dependencies);
});
