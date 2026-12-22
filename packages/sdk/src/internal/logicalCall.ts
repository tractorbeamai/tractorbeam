import * as Inspectable from "effect/Inspectable";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as Fn from "./fn.ts";
import type { Attempt, Ended, replyAt } from "./physicalCall.ts";
import type { EngineError } from "./pipelineEngine.ts";
import { from } from "./query.ts";
import { delay, type Retry } from "./retry.ts";
import { Call } from "./workerProtocol.ts";

export function LogicalCall(fn: Fn.Logical) {
  return Schema.Struct({
    functionId: Schema.String,
    // The order in which the pipeline first demanded its calls.
    sequence: Schema.Int,
    input: Schema.toType(fn.input),
    memoKey: Schema.String,
    since: Schema.UndefinedOr(Schema.Int),
    logicalCallId: Schema.String,
    attempt: Schema.Int,
    status: Fn.status(Schema.toType(fn.output), Schema.toType(fn.error)),
  });
}

export type LogicalCall = ReturnType<typeof LogicalCall>["Type"];

export const Dependency = Schema.Struct({
  parentLogicalCallId: Schema.String,
  // The request's position among its parent's.
  sequence: Schema.Int,
  physicalCallId: Schema.String,
  childLogicalCallId: Schema.String,
  request: Call,
});
export type Dependency = typeof Dependency.Type;

// The calls without an outcome by ID, and what each has requested, in order.
export type Unsettled = {
  readonly calls: ReadonlyMap<string, LogicalCall>;
  readonly requests: ReadonlyMap<string, readonly Dependency[]>;
};

export const Status = Fn.status(Schema.Unknown, Schema.Unknown);
export const queued = Status.cases.Queued.make({});
const terminal = Status.isAnyOf(["Succeeded", "Failed", "Indeterminate"]);

export function settled({ status }: LogicalCall) {
  return terminal(status);
}

function ordinal(call: LogicalCall) {
  const advance = () => call.attempt + 1;
  const idle = () => undefined;
  return Match.valueTags(call.status, {
    Queued: advance,
    Retrying: advance,
    Suspended: () => call.attempt,
    Running: idle,
    Stopped: idle,
    Succeeded: idle,
    Failed: idle,
    Indeterminate: idle,
  });
}

// The children a suspended call last asked for. Earlier results are replayed
// but must not wake the parent again.
function awaited(logicalCallId: string, requests: Unsettled["requests"]) {
  const edges = requests.get(logicalCallId)!;
  const latest = edges.at(-1)!.physicalCallId;

  return edges
    .filter(({ physicalCallId }) => physicalCallId === latest)
    .map(({ childLogicalCallId }) => childLogicalCallId);
}

/** The unsettled calls among these, with every unsettled call they wait for. */
export function waitingOn(ids: Iterable<string>, { calls, requests }: Unsettled) {
  const reached = new Set(ids);
  const found: LogicalCall[] = [];

  for (const id of reached) {
    const call = calls.get(id);

    if (call) {
      found.push(call);

      if (Status.guards.Suspended(call.status)) {
        for (const child of awaited(id, requests)) {
          reached.add(child);
        }
      }
    }
  }

  return found;
}

export function next(call: LogicalCall, retry: Retry, unsettled: Unsettled): Attempt | undefined {
  const attempt = ordinal(call);

  if (attempt === undefined) {
    return;
  }

  const { logicalCallId, input } = call;

  if (Status.guards.Suspended(call.status)) {
    return awaited(logicalCallId, unsettled.requests).some((id) => !unsettled.calls.has(id))
      ? { logicalCallId, input, attempt, delay: 0 }
      : undefined;
  }

  return { logicalCallId, input, attempt, delay: delay(retry, attempt) };
}

export function start(call: LogicalCall): LogicalCall {
  const attempt = ordinal(call);

  if (attempt === undefined) {
    throw new Error(`Cannot start ${call.status._tag}`);
  }

  return { ...call, attempt, status: Status.cases.Running.make({}) };
}

export type Reply = ReturnType<typeof replyAt>;

// Decides what follows from how the last physical call ended, if there was one.
// Nothing else compares attempts with the budget.
function close(call: LogicalCall, last: Ended | undefined, budget: number): LogicalCall {
  if (!last) {
    return { ...call, status: queued };
  }

  const { reply } = last;

  if (Predicate.isTagged(reply, "Suspended")) {
    return { ...call, status: Status.cases.Suspended.make({}) };
  }

  if (call.attempt < budget) {
    return { ...call, status: Status.cases.Retrying.make({}) };
  }

  const status = Predicate.isTagged(reply, "Failure")
    ? Status.cases.Failed.make({ error: reply.failure })
    : Status.cases.Indeterminate.make({});

  return { ...call, status };
}

export function settle(call: LogicalCall, reply: Ended["reply"], budget: number): LogicalCall {
  if (!Status.guards.Running(call.status)) {
    throw new Error(`Cannot settle ${call.status._tag}`);
  }

  if (Predicate.isTagged(reply, "Success")) {
    return { ...call, status: Status.cases.Succeeded.make({ value: reply.success }) };
  }

  return close(call, { reply }, budget);
}

/** Holds unfinished work until the pipeline is reopened. */
export function stop(call: LogicalCall, { cause }: EngineError): LogicalCall {
  if (!Status.guards.Running(call.status) && ordinal(call) === undefined) {
    throw new Error(`Cannot stop ${call.status._tag}`);
  }

  const reason = Inspectable.toStringUnknown(cause, 0);
  return { ...call, status: Status.cases.Stopped.make({ reason }) };
}

/** Applies the current budget to work that the previous process left behind. */
export function recover(call: LogicalCall, last: Ended | undefined, budget: number): LogicalCall {
  const { Running, Retrying, Stopped } = Status.guards;

  return Running(call.status) || Retrying(call.status) || Stopped(call.status)
    ? close(call, last, budget)
    : call;
}

/** A suspended call can never finish once a child it needs has no known result. */
export function abandon(
  call: LogicalCall,
  requests: Unsettled["requests"],
  indeterminate: ReadonlySet<string>,
): LogicalCall {
  return Status.guards.Suspended(call.status) &&
    awaited(call.logicalCallId, requests).some((id) => indeterminate.has(id))
    ? { ...call, status: Status.cases.Indeterminate.make({}) }
    : call;
}

type CallTable = { kind: "table"; id: string; schema: ReturnType<typeof LogicalCall> };
type DependencyTable = { kind: "table"; id: string; schema: typeof Dependency };

// Stored rows as queries see them.
export const visible = (calls: CallTable) =>
  from(calls).select(({ logicalCallId, input, memoKey, status }) => ({
    logicalCallId,
    input,
    memoKey,
    status,
  }));

export const visibleDependencies = (edges: DependencyTable) =>
  from(edges).select((edge) => ({
    parentLogicalCallId: edge.parentLogicalCallId,
    physicalCallId: edge.physicalCallId,
    childLogicalCallId: edge.childLogicalCallId,
    functionId: edge.request.functionId,
  }));
