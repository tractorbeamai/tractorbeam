import * as Duration from "effect/Duration";
import * as Inspectable from "effect/Inspectable";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type { EngineError } from "../engine.ts";
import { eq, from, type Query } from "../query/query.ts";
import { type Attempt, type Ended, ParentSpan } from "./attempt.ts";
import { Call } from "./replay.ts";

// TODO: Explore serializing Effect Schedule for durable retries. Keep policies data-only for now.
export type Retry = {
  readonly maxAttempts: number;
  readonly initialDelay?: Duration.Input;
  readonly maxDelay?: Duration.Input;
  readonly multiplier?: number;
};

export function validateRetry(name: string, retry: Retry) {
  if (!Number.isSafeInteger(retry.maxAttempts) || retry.maxAttempts < 1) {
    throw new RangeError(`${name}: retry.maxAttempts must be a positive integer`);
  }

  if (
    retry.multiplier !== undefined &&
    (!Number.isFinite(retry.multiplier) || retry.multiplier <= 0)
  ) {
    throw new RangeError(`${name}: retry.multiplier must be positive and finite`);
  }
}

// Covers both histories. Each procedure keeps only the fields its history shows:
// a delivery's shows why it is retrying, and a function's shows its answer.
export const Status = Schema.TaggedUnion({
  Queued: {},
  Running: {},
  Suspended: {},
  Retrying: { error: Schema.optionalKey(Schema.Unknown) },
  Stopped: { reason: Schema.String },
  Indeterminate: {},
  Succeeded: { value: Schema.optionalKey(Schema.Unknown) },
  Failed: { error: Schema.Unknown },
});

// One call to a function or one delivery to an outbox. An outbox calls its writer
// like a function without an answer, and its deliveries never wait for calls.
export function LogicalCall(input: Schema.Top, status: Schema.Top) {
  return Schema.Struct({
    // The function or outbox.
    functionId: Schema.String,
    // The order in which the pipeline created its calls and deliveries.
    sequence: Schema.Int,
    input,
    memoKey: Schema.String,
    since: Schema.UndefinedOr(Schema.Int),
    logicalCallId: Schema.String,
    attempt: Schema.Int,
    // When its next attempt can start, in milliseconds. Orders the queue.
    readyAt: Schema.Finite,
    // The span that first needed it. A worker's own spans continue it.
    trace: Schema.UndefinedOr(ParentSpan),
    status: status as typeof Status,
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

export const queued = Status.cases.Queued.make({});
const terminal = Status.isAnyOf(["Succeeded", "Failed", "Indeterminate"]);

export function settled({ status }: LogicalCall) {
  return terminal(status);
}

// The delay after this many attempts. Growth can overflow a number, so cap it.
const delay = ({ initialDelay = 0, multiplier = 2, maxDelay }: Retry, attempts: number) =>
  Math.min(
    Duration.toMillis(maxDelay ?? Duration.infinity),
    Duration.toMillis(initialDelay) *
      Math.min(multiplier ** (attempts - 1), Number.MAX_SAFE_INTEGER),
    Number.MAX_SAFE_INTEGER,
  );

type Startable = Pick<LogicalCall, "logicalCallId" | "input" | "attempt" | "readyAt" | "trace"> & {
  readonly status: { readonly _tag: LogicalCall["status"]["_tag"] };
};

// The number of a call's next attempt, if it can have one.
export function ordinal(call: Pick<Startable, "attempt" | "status">) {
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

// The next attempt of a call that can have one. Whether a suspended call has an answer
// to resume with depends on other calls, which a query decides.
export function next(call: Startable): Attempt | undefined {
  const { logicalCallId, input, readyAt, trace } = call;
  const attempt = ordinal(call);
  return attempt === undefined ? undefined : { logicalCallId, input, attempt, readyAt, trace };
}

/**
 * What a use from this input position makes of the call for its key. The first use
 * creates it. One from an earlier position moves unfinished work there, so that
 * input waits for it.
 */
export function demand(
  existing: LogicalCall | undefined,
  since: number | undefined,
  fresh: () => LogicalCall,
): LogicalCall {
  if (!existing) {
    return fresh();
  }

  return settled(existing) || (existing.since ?? Infinity) <= (since ?? Infinity)
    ? existing
    : { ...existing, since };
}

export function start(call: LogicalCall): LogicalCall {
  const attempt = ordinal(call);

  if (attempt === undefined) {
    throw new Error(`Cannot start ${call.status._tag}`);
  }

  return { ...call, attempt, status: Status.cases.Running.make({}) };
}

// Decides what follows from how the last physical call ended, if there was one.
// Nothing else compares attempts with the budget.
function close(call: LogicalCall, last: Ended | undefined, retry: Retry, at: number): LogicalCall {
  if (!last) {
    return { ...call, status: queued };
  }

  const { reply } = last;

  if (Predicate.isTagged(reply, "Suspended")) {
    return { ...call, status: Status.cases.Suspended.make({}) };
  }

  const failure = Predicate.isTagged(reply, "Failure") ? reply : undefined;

  if (call.attempt < retry.maxAttempts) {
    const error = failure ? failure.failure : "No acknowledgement";
    const status = Status.cases.Retrying.make({ error });
    return { ...call, status, readyAt: at + delay(retry, call.attempt) };
  }

  const status = failure
    ? Status.cases.Failed.make({ error: failure.failure })
    : Status.cases.Indeterminate.make({});

  return { ...call, status };
}

export function settle(
  call: LogicalCall,
  reply: Ended["reply"],
  retry: Retry,
  at: number,
): LogicalCall {
  if (!Status.guards.Running(call.status)) {
    throw new Error(`Cannot settle ${call.status._tag}`);
  }

  if (Predicate.isTagged(reply, "Success")) {
    return { ...call, status: Status.cases.Succeeded.make({ value: reply.success }) };
  }

  return close(call, { reply }, retry, at);
}

/** Holds unfinished work until the pipeline is reopened. */
export function stop(call: LogicalCall, { cause }: EngineError): LogicalCall {
  if (!Status.guards.Running(call.status) && ordinal(call) === undefined) {
    throw new Error(`Cannot stop ${call.status._tag}`);
  }

  const reason = Inspectable.toStringUnknown(cause, 0);
  return { ...call, status: Status.cases.Stopped.make({ reason }) };
}

/** Applies the current retry policy to work that the previous process left behind. */
export function recover(
  call: LogicalCall,
  last: Ended | undefined,
  retry: Retry,
  at: number,
): LogicalCall {
  const { Running, Retrying, Stopped } = Status.guards;

  return Running(call.status) || Retrying(call.status) || Stopped(call.status)
    ? close(call, last, retry, at)
    : call;
}

/** A suspended call can never finish once a child it needs has no known result. */
export function abandon(call: LogicalCall): LogicalCall {
  if (!Status.guards.Suspended(call.status)) {
    throw new Error(`Cannot abandon ${call.status._tag}`);
  }

  return { ...call, status: Status.cases.Indeterminate.make({}) };
}

export type Calls = Query<Omit<ReturnType<typeof LogicalCall>["fields"], "functionId">>;
type DependencyTable = { kind: "table"; id: string; schema: typeof Dependency };

// Stored rows as queries see them.
export const visible = (calls: Calls) =>
  from(calls).select(({ logicalCallId, input, memoKey, status }) => ({
    logicalCallId,
    input,
    memoKey,
    status,
  }));

export const visibleDependencies = (edges: DependencyTable, parents: Calls) =>
  from(edges)
    .semiJoin(parents, (edge, parent) => eq(edge.parentLogicalCallId, parent.logicalCallId))
    .select((edge) => ({
      parentLogicalCallId: edge.parentLogicalCallId,
      physicalCallId: edge.physicalCallId,
      childLogicalCallId: edge.childLogicalCallId,
      functionId: edge.request.functionId,
    }));
