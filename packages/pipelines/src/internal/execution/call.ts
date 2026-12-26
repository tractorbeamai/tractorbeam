import * as Duration from "effect/Duration";
import * as Inspectable from "effect/Inspectable";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type { EngineError } from "../engine.ts";
import { eq, from, type Query } from "../query/query.ts";
import { logicalCallId, physicalCallId, type Reply } from "./attempt.ts";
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
const Status = Schema.TaggedUnion({
  Queued: {},
  Running: {},
  Suspended: {},
  Retrying: { error: Schema.optionalKey(Schema.Unknown) },
  Stopped: { reason: Schema.String },
  Indeterminate: {},
  Succeeded: { value: Schema.optionalKey(Schema.Unknown) },
  Failed: { error: Schema.Unknown },
});

// One call to a function or one delivery to an outbox, as queries see it. An outbox calls
// its writer like a function without an answer, and its deliveries never wait for calls.
export function LogicalCall<I extends Schema.Top>(input: I, status: Schema.Top) {
  return Schema.Struct({
    // The function or outbox.
    functionId: Schema.String,
    logicalCallId,
    memoKey: Schema.String,
    input,
    attempt: Schema.Int,
    status: status as typeof Status,
  });
}

export const Stored = LogicalCall(Schema.Json, Status);

// What the engine chose for a call when nothing else on record implies it: to retry, to
// give up or to stop. It holds until a later attempt ends.
export type Decision = {
  readonly logicalCallId: string;
  readonly attempt: number;
  // When its next attempt can start, in milliseconds.
  readonly readyAt: number;
  readonly status: typeof Status.Type;
};

type Attempted = Omit<Decision, "status">;

export const Dependency = Schema.Struct({
  parentLogicalCallId: logicalCallId,
  // The request's position among its parent's.
  sequence: Schema.Int,
  physicalCallId,
  childLogicalCallId: logicalCallId,
  request: Call,
});
export type Dependency = typeof Dependency.Type;

// The delay after this many attempts. Growth can overflow a number, so cap it.
const delay = ({ initialDelay = 0, multiplier = 2, maxDelay }: Retry, attempts: number) =>
  Math.min(
    Duration.toMillis(maxDelay ?? Duration.infinity),
    Duration.toMillis(initialDelay) *
      Math.min(multiplier ** (attempts - 1), Number.MAX_SAFE_INTEGER),
    Number.MAX_SAFE_INTEGER,
  );

const decide = (
  { logicalCallId, attempt, readyAt }: Attempted,
  status: Decision["status"],
  at = readyAt,
): Decision => ({ logicalCallId, attempt, readyAt: at, status });

/**
 * What the engine decides when a physical call ends without an answer. A suspension
 * needs no decision, since its requests say what it waits for. Nothing else compares
 * attempts with the budget.
 */
export function settle(
  call: Attempted,
  reply: Reply | undefined,
  retry: Retry,
  at: number,
): Decision | undefined {
  if (Predicate.isTagged(reply, "Success") || Predicate.isTagged(reply, "Suspended")) {
    return undefined;
  }

  const failure = Predicate.isTagged(reply, "Failure") ? reply : undefined;

  if (call.attempt < retry.maxAttempts) {
    const error = failure ? failure.failure : "No acknowledgement";
    return decide(call, Status.cases.Retrying.make({ error }), at + delay(retry, call.attempt));
  }

  return decide(
    call,
    failure
      ? Status.cases.Failed.make({ error: failure.failure })
      : Status.cases.Indeterminate.make({}),
  );
}

/** Holds unfinished work until the pipeline is reopened. */
export function stop(call: Attempted, { cause }: EngineError): Decision {
  const reason = Inspectable.toStringUnknown(cause, 0);
  return decide(call, Status.cases.Stopped.make({ reason }));
}

/** A suspended call can never finish once a child it needs has no known result. */
export const abandon = (call: Attempted): Decision =>
  decide(call, Status.cases.Indeterminate.make({}));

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
    .whereExists(parents, (edge, parent) => eq(edge.parentLogicalCallId, parent.logicalCallId))
    .select((edge) => ({
      parentLogicalCallId: edge.parentLogicalCallId,
      physicalCallId: edge.physicalCallId,
      childLogicalCallId: edge.childLogicalCallId,
      functionId: edge.request.functionId,
    }));
