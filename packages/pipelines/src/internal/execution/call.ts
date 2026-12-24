import * as Duration from "effect/Duration";
import * as Inspectable from "effect/Inspectable";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type { EngineError } from "../engine.ts";
import {
  add,
  and,
  coalesce,
  eq,
  expression,
  from,
  isSome,
  mul,
  object,
  view,
  type Query,
} from "../query/query.ts";
import {
  type Ended,
  logicalCallId,
  ParentSpan,
  physicalCallId,
  Stored as Physical,
} from "./attempt.ts";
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
export function Request<I extends Schema.Top>(input: I) {
  return Schema.Struct({
    // The function or outbox.
    functionId: Schema.String,
    // The order in which the pipeline created its calls and deliveries.
    sequence: Schema.Int,
    input,
    memoKey: Schema.String,
    since: Schema.UndefinedOr(Schema.Int),
    logicalCallId,
    // When its next attempt can start, in milliseconds. Orders the queue.
    readyAt: Schema.Finite,
    // The span that first needed it. A worker's own spans continue it.
    trace: Schema.UndefinedOr(ParentSpan),
  });
}

export type Request = ReturnType<typeof Request>["Type"];

// A request with what its physical calls and the engine's decisions say about it.
export function LogicalCall<I extends Schema.Top>(input: I, status: Schema.Top) {
  return Schema.Struct({
    ...Request(input).fields,
    attempt: Schema.Int,
    status: status as typeof Status,
  });
}

// What the engine chose for a call when nothing else on record implies it: to retry, to
// give up or to stop. It holds until a later attempt ends.
export const Decision = (status: Schema.Top) =>
  Schema.Struct({
    logicalCallId,
    attempt: Schema.Int,
    readyAt: Schema.Finite,
    status: status as typeof Status,
  });

export type Decision = ReturnType<typeof Decision>["Type"];

export type LogicalCall = ReturnType<typeof LogicalCall>["Type"];
export const Stored = LogicalCall(Schema.Json, Status);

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

/**
 * What a use from this input position makes of the call for its key. The first use
 * creates it. One from an earlier position moves it there, so that
 * input waits for it.
 */
export function demand(
  existing: Request | undefined,
  since: number | undefined,
  fresh: () => Request,
): Request {
  if (!existing) {
    return fresh();
  }

  return (existing.since ?? Infinity) <= (since ?? Infinity) ? existing : { ...existing, since };
}

const decide = (
  { logicalCallId, attempt, readyAt }: Pick<LogicalCall, "logicalCallId" | "attempt" | "readyAt">,
  status: Decision["status"],
  at = readyAt,
): Decision => ({ logicalCallId, attempt, readyAt: at, status });

/**
 * What the engine decides when a physical call ends without an answer. A suspension
 * needs no decision, since its requests say what it waits for. Nothing else compares
 * attempts with the budget.
 */
export function settle(
  call: LogicalCall,
  reply: Ended["reply"],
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
export function stop(call: LogicalCall, { cause }: EngineError): Decision {
  const reason = Inspectable.toStringUnknown(cause, 0);
  return decide(call, Status.cases.Stopped.make({ reason }));
}

/** A suspended call can never finish once a child it needs has no known result. */
export const abandon = (call: Parameters<typeof decide>[0]): Decision =>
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

// `_tag` is a column here, so a schema's `make` can't build it.
const tag = "_tag";

type Table<S> = { kind: "table"; id: string; schema: S };

const Event = Schema.Struct({
  id: Schema.String,
  attempt: Schema.Int,
  // Its place among the events of one attempt.
  order: Schema.Int,
  status: Status,
});

/**
 * Every call, with its status: the latest thing on record about it. Within an attempt, a
 * suspension comes first, since the attempt then runs again, and an answer or decision
 * ends it.
 */
export function derive({
  calls,
  physicalCalls,
  decisions,
}: {
  calls: Table<ReturnType<typeof Request<typeof Schema.Json>>>;
  physicalCalls: Table<typeof Physical>;
  decisions: Table<ReturnType<typeof Decision>>;
}) {
  const queued = from(calls).select((call) => ({
    id: call.logicalCallId,
    attempt: expression(Schema.Int, { literal: 0 }),
    order: expression(Schema.Int, { literal: 0 }),
    status: object(Status, { [tag]: "Queued" }),
  }));

  const replies = from(physicalCalls)
    .unnest(() => ({
      member: expression(Schema.Array(Physical.fields.calls.value), { path: ["calls"] }),
    }))
    .select((call) => ({
      id: call.member.logicalCallId,
      attempt: call.member.attempt,
      physical: call.status,
      answered: isSome(call.member.result),
      reply: expression(Schema.String, { path: ["member", "result", "value", "_tag"] }),
      value: expression(Schema.Json, { path: ["member", "result", "value", "success"] }),
    }));

  const running = from(replies)
    .where((call) => eq(call.physical, "running"))
    .select((call) => ({
      id: call.id,
      attempt: call.attempt,
      order: expression(Schema.Int, { literal: 2 }),
      status: object(Status, { [tag]: "Running" }),
    }));

  // One attempt can suspend several times.
  const suspended = from(replies)
    .where((call) => and(eq(call.physical, "completed"), eq(call.answered, false)))
    .select((call) => ({
      id: call.id,
      attempt: call.attempt,
      order: expression(Schema.Int, { literal: 0 }),
      status: object(Status, { [tag]: "Suspended" }),
    }))
    .distinct();

  // A failure or a lost reply leaves a decision instead.
  const succeeded = from(replies)
    .where((call) => and(eq(call.physical, "completed"), eq(call.reply, "Success")))
    .select((call) => ({
      id: call.id,
      attempt: call.attempt,
      order: expression(Schema.Int, { literal: 1 }),
      status: object(Status, { [tag]: "Succeeded", value: call.value }),
    }));

  const decided = from(decisions).select((decision) => ({
    id: decision.logicalCallId,
    attempt: decision.attempt,
    order: expression(Schema.Int, { literal: 1 }),
    status: decision.status,
  }));

  const events = {
    id: "events",
    schema: Event,
    unionAll: [queued, running, suspended, succeeded, decided],
  };

  const latest = from(events)
    .latestBy(
      (event) => event.id,
      (event) => add(mul(event.attempt, 3), event.order),
    )
    .select((event) => ({ id: event.id, attempt: event.attempt, status: event.status }));

  const current = from(calls)
    .join(latest, (call, event) => eq(call.logicalCallId, event.id))
    .select(({ left, right }) => ({ ...left, attempt: right.attempt, status: right.status }));

  return view(
    `${calls.id}/status`,
    from(current)
      .leftJoin(decisions, (call, decision) => eq(call.logicalCallId, decision.logicalCallId))
      .select(({ left, right }) => ({
        ...left,
        readyAt: coalesce(right.readyAt, left.readyAt),
      })),
    { materialized: true },
  );
}
