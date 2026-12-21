import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type * as Dispatch from "./dispatch.ts";
import type * as Fn from "./fn.ts";
import { Call } from "./workerProtocol.ts";

// TODO: Explore effect/workflow's WorkflowEngine for nested calls. Workers already
// suspend with Workflow.suspend, and replay sends a parent its children's results
// the way WorkflowEngine replays Activity results, with DurableDeferred-style
// wake-ups. Calls here share outcomes across parents by memo key and batch
// across logical calls, which one workflow execution does not model.
export type RecordedCall = {
  functionId: string;
  input: unknown;
  key: string;
  since: number | undefined;
  logicalCallId: string;
  attempts: readonly (Dispatch.Started | Dispatch.Report)[];
  status: Status;
};

// queued → running → (suspended | retrying → running)* → settled. A suspension
// ends a physical invocation but leaves its attempt open. Dispatch errors
// leave work unfinished until restart checks the recorded attempt budget.
const Status = Schema.Literals(["queued", "running", "suspended", "retrying", "settled"]);
export type Status = typeof Status.Type;

// The worker supplies requests. The engine binds their IDs before publication.
const Suspended = Schema.TaggedStruct("Suspended", {
  calls: Schema.NonEmptyArray(
    Schema.Struct({
      ...Call.fields,
      childLogicalCallId: Schema.optionalKey(Schema.String),
    }),
  ),
});

export function* dependencies(call: RecordedCall) {
  for (const { physicalCallId, reply } of call.attempts) {
    if (Predicate.isTagged(reply, "Suspended")) {
      const suspension: typeof Suspended.Type = reply;

      for (const request of suspension.calls) {
        if (request.childLogicalCallId !== undefined) {
          yield { ...request, physicalCallId, childLogicalCallId: request.childLogicalCallId };
        }
      }
    }
  }
}

const Started = Schema.Struct({
  physicalCallId: Schema.String,
  attempt: Schema.Int,
  startedAt: Schema.Finite,
});

// Stored calls of one function. Its schemas type the input and the outcome.
export function RecordedCall(fn: Fn.Logical): Schema.Schema<RecordedCall> {
  const Reply = Schema.Union([
    Schema.Result(Schema.toType(fn.output), Schema.toType(fn.error)),
    Suspended,
  ]);

  const Report = Schema.Struct({
    ...Started.fields,
    completedAt: Schema.Finite,
    reply: Schema.UndefinedOr(Reply),
  });

  return Schema.Struct({
    functionId: Schema.String,
    input: Schema.toType(fn.input),
    key: Schema.String,
    since: Schema.UndefinedOr(Schema.Int),
    logicalCallId: Schema.String,
    // A started attempt has no completion time, so it never decodes as a reply.
    attempts: Schema.Array(Schema.Union([Report, Started])),
    status: Status,
  });
}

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
  // The engine records the children a suspended attempt asked for.
  Bound: { readonly childIds: readonly string[] };
  DispatchFailed: {};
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
    Bound: ({ childIds }) => {
      const report = call.attempts.at(-1);

      if (report?.completedAt === undefined || !Predicate.isTagged(report.reply, "Suspended")) {
        return call;
      }

      const calls = Arr.map(report.reply.calls, (request, i) => ({
        ...request,
        childLogicalCallId: childIds[i]!,
      }));

      return to("suspended", [
        ...call.attempts.slice(0, -1),
        { ...report, reply: { ...report.reply, calls } },
      ]);
    },
    DispatchFailed: () => (call.status === "running" ? to("queued") : call),
    Abandoned: () => to("settled"),
    Resumed: ({ budget }) =>
      call.status === "suspended"
        ? call
        : to((call.attempts.at(-1)?.attempt ?? 0) < budget ? "queued" : "settled"),
  });
}

// Several logical calls can share one physical invocation. Project the
// public relations together so they agree on running and uncertain attempts.
export function inspect(
  fn: Fn.Logical,
  history: Iterable<RecordedCall>,
  sources: Map<string, readonly unknown[]>,
) {
  const logical = [];
  const physical = [];
  const callsByPhysicalId = new Map<string, unknown[]>();
  const edges = [];

  for (const call of history) {
    if (call.functionId !== fn.id) {
      continue;
    }

    let outcome = Option.none<Result.Result<unknown, unknown>>();

    for (const { physicalCallId, childLogicalCallId, functionId } of dependencies(call)) {
      edges.push({
        parentLogicalCallId: call.logicalCallId,
        physicalCallId,
        childLogicalCallId,
        functionId,
      });
    }

    for (const [i, report] of call.attempts.entries()) {
      const { physicalCallId, reply, attempt } = report;

      outcome = Result.isResult(reply) ? Option.some(reply) : Option.none();

      const entry = { logicalCallId: call.logicalCallId, attempt, result: outcome };
      const batch = callsByPhysicalId.get(physicalCallId);

      if (batch) {
        batch.push(entry);
        continue;
      }

      const calls = [entry];
      callsByPhysicalId.set(physicalCallId, calls);
      const running = call.status === "running" && i === call.attempts.length - 1;
      const settled = reply ? "completed" : "indeterminate";

      physical.push({
        physicalCallId,
        calls,
        status: running ? "running" : settled,
        authorizedAt: DateTime.makeUnsafe(report.startedAt),
        completedAt: reply ? Option.some(DateTime.makeUnsafe(report.completedAt)) : Option.none(),
      });
    }

    logical.push({
      logicalCallId: call.logicalCallId,
      input: call.input,
      memoKey: call.key,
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
  sources.set(fn.physicalCalls.id, physical);
  sources.set(fn.dependencies.id, edges);
}
