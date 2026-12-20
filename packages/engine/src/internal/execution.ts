import type * as Fn from "@tractorbeam/sdk/Fn";
import { Call, Suspended } from "@tractorbeam/sdk/WorkerProtocol";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type * as Dispatch from "./dispatch.ts";

// TODO: Explore effect/workflow's WorkflowEngine for nested calls. Workers already
// suspend with Workflow.suspend, and replay sends a parent its children's results
// the way WorkflowEngine replays Activity results, with DurableDeferred-style
// wake-ups. Calls here differ: they share outcomes across parents by memo key,
// batch across logical calls and retire at zero demand, which one workflow
// execution does not model.
export type RecordedCall = {
  functionId: string;
  input: unknown;
  key: string;
  since: number | undefined;
  retain: boolean;
  logicalCallId: string;
  attempts: readonly (Dispatch.Started | Dispatch.Report)[];
  dependencies?: readonly Dependency[];
  status: Status;
};

// queued → running → (suspended | retrying → running)* → settled. A suspension
// ends a physical invocation but leaves its attempt open. A dispatch failure
// abandons unfinished work, and a restart requeues it while its retry budget
// lasts. Settled is terminal, and its last attempt decides the outcome.
const Status = Schema.Literals(["queued", "running", "suspended", "retrying", "settled"]);
export type Status = typeof Status.Type;

// A child call that one suspended physical invocation asked for.
const Dependency = Schema.Struct({
  ...Call.fields,
  childLogicalCallId: Schema.String,
  physicalCallId: Schema.String,
});

export type Dependency = typeof Dependency.Type;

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
    retain: Schema.Boolean,
    logicalCallId: Schema.String,
    // A started attempt has no completion time, so it never decodes as a reply.
    attempts: Schema.Array(Schema.Union([Report, Started])),
    dependencies: Dependency.pipe(Schema.Array, Schema.optionalKey),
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
  Bound: { readonly dependencies: readonly Dependency[] };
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
    Bound: ({ dependencies }) => (call.status === "suspended" ? { ...call, dependencies } : call),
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
  eligible: (call: RecordedCall) => boolean,
  sources: Map<string, readonly unknown[]>,
) {
  const logical = [];
  const physical = new Map<string, unknown>();
  const attempts = [];
  const dependencies = [];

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

      outcome = Result.isResult(reply) ? Option.some(reply) : Option.none();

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
}
