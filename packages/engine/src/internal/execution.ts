import type * as Fn from "@tractorbeam/sdk/Fn";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type * as Dispatch from "./dispatch.ts";

export type RecordedCall = {
  target: string;
  input: unknown;
  key: string;
  since: number | undefined;
  retain: boolean;
  logicalCallId: string;
  attempts: readonly (Dispatch.Started | Dispatch.Report)[];
  status?: "queued" | "running" | "retrying";
};

// A start and a reply describe the same attempt. Retry numbers are one-based.
export function record(fn: Fn.Logical) {
  const encode = fn.error.pipe(Schema.toType, Schema.toCodecJson, Schema.encodeEffect);
  return Effect.fnUntraced(function* (call: RecordedCall, update: Dispatch.Update) {
    let { report } = update;

    if (report.result && Result.isFailure(report.result)) {
      const failure = yield* encode(report.result.failure);
      report = { ...report, result: Result.fail(failure) };
    }

    const attempts = call.attempts.slice(0, update.attempt - 1);
    attempts.push(report);
    return { ...call, status: update.status, attempts };
  });
}

// Several logical calls can share one physical invocation. Project the three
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
  const decode = fn.error.pipe(Schema.toType, Schema.toCodecJson, Schema.decodeUnknownEffect);

  for (const call of history) {
    if (call.target !== fn.id) {
      continue;
    }

    let outcome = Option.none<Result.Result<unknown, unknown>>();

    for (const [i, report] of call.attempts.entries()) {
      const { physicalCallId, result } = report;

      if (result && Result.isFailure(result)) {
        const failure = yield* decode(result.failure);
        outcome = Option.some(Result.fail(failure));
      } else {
        outcome = Option.fromUndefinedOr(result);
      }

      attempts.push({
        logicalCallId: call.logicalCallId,
        physicalCallId,
        attempt: i + 1,
        result: outcome,
      });

      const running = call.status === "running" && i === call.attempts.length - 1;
      const settled = result ? "completed" : "indeterminate";

      physical.set(physicalCallId, {
        physicalCallId,
        status: running ? "running" : settled,
        authorizedAt: DateTime.makeUnsafe(report.startedAt),
        completedAt: result ? Option.some(DateTime.makeUnsafe(report.completedAt)) : Option.none(),
      });
    }

    logical.push({
      logicalCallId: call.logicalCallId,
      input: call.input,
      memoKey: call.key,
      isEligibleMemoTarget: eligible(call),
      outcome: call.status ? Option.none() : outcome,
      status:
        call.status ??
        Option.match(outcome, {
          onNone: () => "indeterminate",
          onSome: (result) => (Result.isSuccess(result) ? "succeeded" : "failed"),
        }),
    });
  }

  sources.set(fn.logicalCalls.id, logical);
  sources.set(fn.physicalCalls.id, [...physical.values()]);
  sources.set(fn.attempts.id, attempts);
});
