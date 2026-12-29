import * as Duration from "effect/Duration";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { eq, from, type Query } from "../query/query.ts";
import { logicalCallId, physicalCallId, type Reply } from "./physicalCall.ts";

// TODO: Explore serializing Effect Schedule for durable retries. Keep policies data-only for now.
export type Retry = {
  readonly maxAttempts: number;
  readonly initialDelay?: Duration.Input;
  readonly maxDelay?: Duration.Input;
  readonly multiplier?: number;
};

export const Logical = Symbol.for("@tractorbeam/pipelines/Logical");

/**
 * A function or an outbox, as the engine sees it. An outbox's input is a delivery. The input
 * and status describe decoded values, and keep their fields so that queries can read them.
 */
export type Procedure = {
  readonly kind: "Function" | "Outbox";
  readonly id: string;
  readonly input: Schema.Top;
  readonly output: Schema.Top;
  readonly error: Schema.Top;
  // What a logical call or delivery shows in its history.
  readonly status: Schema.Top;
  readonly retry: Retry;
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

// One logical call to a function or one delivery to an outbox, as queries see it. An outbox
// uses its writer like a function without an answer, and its deliveries never suspend.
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

/** How an attempt ended, and when its logical call can try again. Without a time, it's final. */
export type Settled = {
  readonly status: "Succeeded" | "Failed" | "Suspended" | "Indeterminate";
  readonly retryAt?: number;
};

export const Dependency = Schema.Struct({
  parentLogicalCallId: logicalCallId,
  physicalCallId,
  childLogicalCallId: logicalCallId,
  input: Schema.Json,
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

/**
 * How an attempt ended, given its reply, if there was one. Nothing else compares attempts
 * with the budget.
 */
export function settle(
  attempt: number,
  reply: Reply | undefined,
  retry: Retry,
  at: number,
): Settled {
  if (Predicate.isTagged(reply, "Success")) {
    return { status: "Succeeded" };
  }

  if (Predicate.isTagged(reply, "Suspended")) {
    return { status: "Suspended" };
  }

  return again(attempt, reply ? "Failed" : "Indeterminate", retry, at);
}

/** Tries an attempt without an answer again, if the budget allows it. */
export const again = (
  attempt: number,
  status: "Failed" | "Indeterminate",
  retry: Retry,
  at: number,
): Settled =>
  attempt < retry.maxAttempts ? { status, retryAt: at + delay(retry, attempt) } : { status };

export type LogicalCalls = Query<Omit<ReturnType<typeof LogicalCall>["fields"], "functionId">>;
type LogicalCallTable = { kind: "table"; id: string; schema: typeof Stored };
type DependencyTable = { kind: "table"; id: string; schema: typeof Dependency };

// Stored rows as queries see them.
export const visible = (stored: LogicalCalls) =>
  from(stored).select(({ logicalCallId, input, memoKey, status }) => ({
    logicalCallId,
    input,
    memoKey,
    status,
  }));

export const visibleDependencies = (
  edges: DependencyTable,
  parents: LogicalCalls,
  children: LogicalCallTable,
) =>
  from(edges)
    .whereExists(parents, (edge, parent) => eq(edge.parentLogicalCallId, parent.logicalCallId))
    .join(children, (edge, child) => eq(edge.childLogicalCallId, child.logicalCallId))
    .select(({ left: edge, right: child }) => ({
      parentLogicalCallId: edge.parentLogicalCallId,
      physicalCallId: edge.physicalCallId,
      childLogicalCallId: edge.childLogicalCallId,
      functionId: child.functionId,
    }));
