import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Inspectable from "effect/Inspectable";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { OutboxError, Status, Undeliverable } from "./outbox.ts";
import { Outcome, type Ended } from "./physicalCall.ts";
import { EngineError } from "./pipelineEngine.ts";
import { Change, eq, type Fields, from, type Query } from "./query.ts";
import { delay, type Retry } from "./retry.ts";

export function Delivery(query: Query<Fields>) {
  return Schema.Struct({
    // An outbox delivers in this order.
    sequence: Schema.Int,
    since: Schema.UndefinedOr(Schema.Int),
    deliveryId: Schema.String,
    changes: query.schema.pipe(Schema.toType, Change, Schema.Array),
    attempt: Schema.Int,
    status: Status,
  });
}

export type Delivery = ReturnType<typeof Delivery>["Type"];

export function queued(
  changes: Delivery["changes"],
  since: number | undefined,
  sequence: number,
): Delivery {
  return {
    deliveryId: SecureRandom.uuidV4Unsafe(),
    sequence,
    attempt: 0,
    since,
    changes,
    status: Status.cases.Queued.make({}),
  };
}

type Table = {
  kind: "table";
  id: string;
  schema: ReturnType<typeof Delivery>;
};

export const unacknowledged = (deliveries: Table) =>
  from(deliveries)
    .where(({ status }) => eq(eq(status._tag, "Succeeded"), false))
    .select((delivery) => delivery);

// Stored deliveries as queries see them.
export const visible = (deliveries: Table) =>
  from(deliveries).select(({ deliveryId, changes, attempt, status }) => ({
    deliveryId,
    changes,
    attempt,
    status,
  }));

const exhausted = Status.isAnyOf(["Failed", "Indeterminate"]);
const ready = Status.isAnyOf(["Queued", "Retrying"]);
const recoverable = Status.isAnyOf(["Running", "Retrying", "Stopped"]);

// Any delivery in the input prefix has to wait for its queue's head.
export function unfinished(
  queues: ReadonlyMap<string, readonly Delivery[]>,
  within: (row: Delivery) => boolean,
  stops: ReadonlyMap<string, EngineError>,
) {
  let remains = false;
  let failure: EngineError | undefined;

  for (const [outbox, rows] of queues) {
    if (!rows.some(within)) {
      continue;
    }

    remains = true;
    const { deliveryId, attempt, status } = rows[0]!;

    if (exhausted(status)) {
      const cause = Undeliverable.make({ outbox, deliveryId, attempts: attempt });
      return { remains, failure: EngineError.make({ cause }) };
    }

    failure ??= stops.get(deliveryId);
  }

  return { remains, failure };
}

export function next([head]: readonly Delivery[], retry: Retry) {
  if (!head || !ready(head.status)) {
    return;
  }

  const { deliveryId, changes } = head;
  const attempt = head.attempt + 1;
  return { input: { deliveryId, changes }, attempt, delay: delay(retry, attempt) };
}

export function start(row: Delivery): Delivery {
  if (!ready(row.status)) {
    throw new Error(`Cannot start ${row.status._tag}`);
  }

  return { ...row, attempt: row.attempt + 1, status: Status.cases.Running.make({}) };
}

export function stop(row: Delivery, { cause }: EngineError): Delivery {
  if (!ready(row.status) && !Status.guards.Running(row.status)) {
    throw new Error(`Cannot stop ${row.status._tag}`);
  }

  const reason = Inspectable.toStringUnknown(cause, 0);
  return { ...row, status: Status.cases.Stopped.make({ reason }) };
}

function acknowledgement(
  reply: Result.Result<unknown, unknown> | undefined,
  remaining: boolean,
): Status {
  if (reply && Result.isSuccess(reply)) {
    return Status.cases.Succeeded.make({});
  }

  const error = reply && String(reply.failure);

  if (remaining) {
    return Status.cases.Retrying.make({ error: error ?? "No acknowledgement" });
  }

  return error === undefined
    ? Status.cases.Indeterminate.make({})
    : Status.cases.Failed.make({ error });
}

// The writer returns one acknowledgement. Persist its diagnostic on both rows.
export function finish(row: Delivery, outcome: Outcome, budget: number) {
  if (Outcome.$is("Rejected")(outcome)) {
    return { delivery: stop(row, outcome.error), outcome };
  }

  if (!Status.guards.Running(row.status)) {
    throw new Error(`Cannot settle ${row.status._tag}`);
  }

  const value = Outcome.$is("Replied")(outcome) ? outcome.replies[0] : undefined;
  let reply = Result.isResult(value) ? value : undefined;

  if (reply && Result.isFailure(reply)) {
    const cause = Schema.is(OutboxError)(reply.failure) ? reply.failure.cause : reply.failure;
    reply = Result.fail(Inspectable.toStringUnknown(cause));
    outcome = Outcome.Replied({ replies: [reply] });
  }

  const status = acknowledgement(reply, row.attempt < budget);
  return { delivery: { ...row, status }, outcome };
}

export function recover(row: Delivery, last: Ended | undefined, budget: number): Delivery {
  if (!recoverable(row.status)) {
    return row;
  }

  const status = last
    ? acknowledgement(Result.isResult(last.reply) ? last.reply : undefined, row.attempt < budget)
    : Status.cases.Queued.make({});

  return { ...row, status };
}
