import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type * as Dispatch from "./dispatch.ts";
import * as Fn from "./fn.ts";
import { Call, Suspended } from "./workerProtocol.ts";

export function LogicalCall(fn: Fn.Logical) {
  return Schema.Struct({
    functionId: Schema.String,
    input: Schema.toType(fn.input),
    memoKey: Schema.String,
    since: Schema.UndefinedOr(Schema.Int),
    logicalCallId: Schema.String,
    attempt: Schema.Int,
    status: Fn.status(Schema.toType(fn.output), Schema.toType(fn.error)),
  });
}

export type LogicalCall = ReturnType<typeof LogicalCall>["Type"];

export function PhysicalCall(fn: Pick<Fn.Logical, "output" | "error">) {
  const reply = Schema.Union([
    Schema.Result(Schema.toType(fn.output), Schema.toType(fn.error)),
    Suspended,
  ]);

  return Schema.Struct({
    functionId: Schema.String,
    physicalCallId: Schema.String,
    authorizedAt: Schema.Finite,
    completedAt: Schema.UndefinedOr(Schema.Finite),
    status: Schema.Literals(["running", "completed", "indeterminate"]),
    calls: Schema.NonEmptyArray(
      Schema.Struct({
        logicalCallId: Schema.String,
        attempt: Schema.Int,
        reply: Schema.UndefinedOr(reply),
      }),
    ),
  });
}

export type PhysicalCall = ReturnType<typeof PhysicalCall>["Type"];

export const Dependency = Schema.Struct({
  parentLogicalCallId: Schema.String,
  physicalCallId: Schema.String,
  childLogicalCallId: Schema.String,
  request: Call,
});
export type Dependency = typeof Dependency.Type;

export type History = {
  logical: Map<string, LogicalCall>;
  physical: Map<string, PhysicalCall>;
  dependencies: Map<string, readonly Dependency[]>;
};

export const Status = Fn.status(Schema.Unknown, Schema.Unknown);
export const queued = Status.cases.Queued.make({});
const indeterminate = Status.cases.Indeterminate.make({});
const terminal = Status.isAnyOf(["Succeeded", "Failed", "Indeterminate"]);

export function settled({ status }: LogicalCall) {
  return terminal(status);
}

export type Event = Data.TaggedEnum<{
  Started: { readonly logicalCallId: string; readonly report: Dispatch.Started };
  Replied: {
    readonly logicalCallId: string;
    readonly report: Dispatch.Report;
    readonly retry: boolean;
  };
  DispatchFailed: {};
  Abandoned: {};
  Resumed: { readonly budget: number };
}>;

export const Event = Data.taggedEnum<Event>();

export function transition(call: LogicalCall, event: Event): LogicalCall {
  if (settled(call)) {
    return call;
  }

  const to = (status: LogicalCall["status"], attempt = call.attempt): LogicalCall => ({
    ...call,
    status,
    attempt,
  });

  return Event.$match(event, {
    Started: ({ report }) => to(Status.cases.Running.make({}), report.attempt),
    Replied: ({ report: { reply }, retry }) => {
      if (retry) {
        return to(Status.cases.Retrying.make({}));
      }

      switch (reply?._tag) {
        case "Suspended":
          return to(Status.cases.Suspended.make({}));
        case "Success":
          return to(Status.cases.Succeeded.make({ value: reply.success }));
        case "Failure":
          return to(Status.cases.Failed.make({ error: reply.failure }));
        case undefined:
          return to(indeterminate);
      }
    },
    DispatchFailed: () => (Status.guards.Running(call.status) ? to(queued) : call),
    Abandoned: () => to(indeterminate),
    Resumed: ({ budget }) =>
      Status.guards.Suspended(call.status)
        ? call
        : to(call.attempt < budget ? queued : indeterminate),
  });
}

// A queue can return several batches together, in a different order from
// authorization. Keep each physical call's original input order.
export function record(history: History, reports: readonly Dispatch.Update[], outbox?: string) {
  const starts = reports.filter(Event.$is("Started"));
  const responses = reports.filter(Event.$is("Replied"));

  for (const group of Object.values(Arr.groupBy(starts, (r) => r.report.physicalCallId))) {
    const first = group[0];
    const { physicalCallId } = first.report;

    history.physical.set(physicalCallId, {
      functionId: outbox ?? history.logical.get(first.logicalCallId)!.functionId,
      physicalCallId,
      authorizedAt: first.report.startedAt,
      completedAt: undefined,
      status: "running",
      calls: Arr.map(group, ({ logicalCallId, report }) => ({
        logicalCallId,
        attempt: report.attempt,
        reply: undefined,
      })),
    });
  }

  for (const group of Object.values(Arr.groupBy(responses, (r) => r.report.physicalCallId))) {
    const { physicalCallId, completedAt } = group[0].report;
    const physical = history.physical.get(physicalCallId)!;

    const replies = new Map(
      group.map(({ logicalCallId, report }) => [logicalCallId, report.reply]),
    );

    const completed = group.every(({ report }) => report.reply !== undefined);

    history.physical.set(physicalCallId, {
      ...physical,
      status: completed ? "completed" : "indeterminate",
      completedAt: completed ? completedAt : undefined,
      calls: Arr.map(physical.calls, (item) => ({
        ...item,
        reply: replies.get(item.logicalCallId),
      })),
    });
  }

  return responses;
}

export function inspect(
  fn: Fn.Logical,
  history: History,
  sources: Map<string, readonly unknown[]>,
) {
  const logical = [];
  const edges = [];

  for (const { functionId, logicalCallId, input, memoKey, status } of history.logical.values()) {
    if (functionId !== fn.id) {
      continue;
    }

    logical.push({ logicalCallId, input, memoKey, status });

    for (const { request, ...edge } of history.dependencies.get(logicalCallId) ?? []) {
      edges.push({ ...edge, functionId: request.functionId });
    }
  }

  sources.set(fn.logicalCalls.id, logical);
  sources.set(fn.physicalCalls.id, physicalRows(fn.id, history));
  sources.set(fn.dependencies.id, edges);
}

export function physicalRows(id: string, history: History) {
  const physical = [];

  for (const call of history.physical.values()) {
    if (call.functionId !== id) {
      continue;
    }

    physical.push({
      physicalCallId: call.physicalCallId,
      status: call.status,
      authorizedAt: DateTime.makeUnsafe(call.authorizedAt),
      completedAt:
        call.completedAt === undefined
          ? Option.none()
          : Option.some(DateTime.makeUnsafe(call.completedAt)),
      calls: call.calls.map(({ logicalCallId, attempt, reply }) => ({
        logicalCallId,
        attempt,
        result: Result.isResult(reply) ? Option.some(reply) : Option.none(),
      })),
    });
  }

  return physical;
}
