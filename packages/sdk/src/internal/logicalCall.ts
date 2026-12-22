import * as Duration from "effect/Duration";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { Status as DeliveryStatus } from "../Outbox.ts";
import * as Fn from "./fn.ts";
import type { Delivery } from "./outbox.ts";
import { type PhysicalCall, rows } from "./physicalCall.ts";
import { Call, type Results } from "./workerProtocol.ts";

export type Attempt = {
  logicalCallId: string;
  input: unknown;
  attempt: number;
  delay: number;
  results?: typeof Results.Type;
};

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

export type History = {
  logicalCalls: Map<string, LogicalCall>;
  physicalCalls: Map<string, PhysicalCall>;
  dependencies: Map<string, readonly Dependency[]>;
};

export const Status = Fn.status(Schema.Unknown, Schema.Unknown);
export const queued = Status.cases.Queued.make({});
const indeterminate = Status.cases.Indeterminate.make({});
const terminal = Status.isAnyOf(["Succeeded", "Failed", "Indeterminate"]);

export function settled({ status }: LogicalCall) {
  return terminal(status);
}

type Retry = NonNullable<Fn.ExecutionOptions["retry"]>;

const delay = (policy: Retry, attempt: number) =>
  attempt > 1
    ? Math.min(
        Duration.toMillis(policy.maxDelay ?? Duration.infinity),
        Duration.toMillis(policy.initialDelay ?? 0) * (policy.multiplier ?? 2) ** (attempt - 2),
      )
    : 0;

function ordinal(call: LogicalCall | Delivery) {
  const advance = () => call.attempt + 1;
  const idle = () => undefined;
  return Match.valueTags(call.status, {
    Queued: advance,
    Retrying: advance,
    Suspended: () => call.attempt,
    Running: idle,
    Succeeded: idle,
    Failed: idle,
    Indeterminate: idle,
  });
}

export function next(
  call: LogicalCall | Delivery,
  retry: Retry,
  history: History,
): Attempt | undefined {
  const attempt = ordinal(call);

  if (attempt === undefined) {
    return;
  }

  const { logicalCallId, input } =
    "deliveryId" in call
      ? {
          logicalCallId: call.deliveryId,
          input: { deliveryId: call.deliveryId, changes: call.changes },
        }
      : call;

  if (Status.guards.Suspended(call.status)) {
    // Earlier results are replayed but must not wake the parent again.
    const edges = history.dependencies.get(logicalCallId)!;
    const latest = edges.at(-1)!.physicalCallId;

    if (
      !edges.some(
        ({ physicalCallId, childLogicalCallId }) =>
          physicalCallId === latest && settled(history.logicalCalls.get(childLogicalCallId)!),
      )
    ) {
      return;
    }

    return { logicalCallId, input, attempt, delay: 0 };
  }

  if (attempt > retry.maxAttempts) {
    return;
  }

  return { logicalCallId, input, attempt, delay: delay(retry, attempt) };
}

export function start(call: Delivery): Delivery;
export function start(call: LogicalCall): LogicalCall;

export function start(call: LogicalCall | Delivery): LogicalCall | Delivery {
  const attempt = ordinal(call);

  if (attempt === undefined) {
    throw new Error(`Cannot start ${call.status._tag}`);
  }

  return { ...call, attempt, status: Status.cases.Running.make({}) };
}

type Reply = PhysicalCall["calls"][number]["reply"];
export function settle(call: Delivery, reply: Reply, budget: number): Delivery;
export function settle(call: LogicalCall, reply: Reply, budget: number): LogicalCall;

export function settle(
  call: LogicalCall | Delivery,
  reply: Reply,
  budget: number,
): LogicalCall | Delivery {
  if (!Status.guards.Running(call.status)) {
    throw new Error(`Cannot settle ${call.status._tag}`);
  }

  const retry = call.attempt < budget;

  if ("deliveryId" in call) {
    if (Predicate.isTagged(reply, "Success")) {
      return { ...call, status: DeliveryStatus.cases.Succeeded.make({}) };
    }

    const error = Predicate.isTagged(reply, "Failure")
      ? String(reply.failure)
      : "No acknowledgement";

    return deliveryFailure(call, error, retry);
  }

  if (retry && (!reply || Predicate.isTagged(reply, "Failure"))) {
    return { ...call, status: Status.cases.Retrying.make({}) };
  }

  switch (reply?._tag) {
    case "Suspended":
      return { ...call, status: Status.cases.Suspended.make({}) };
    case "Success":
      return { ...call, status: Status.cases.Succeeded.make({ value: reply.success }) };
    case "Failure":
      return { ...call, status: Status.cases.Failed.make({ error: reply.failure }) };
    case undefined:
      return { ...call, status: indeterminate };
  }
}

function deliveryFailure(call: Delivery, error: string, retry: boolean): Delivery {
  const status = retry ? DeliveryStatus.cases.Retrying : DeliveryStatus.cases.Failed;
  return { ...call, status: status.make({ error }) };
}

export function reject(call: Delivery): Delivery;
export function reject(call: LogicalCall): LogicalCall;

export function reject(call: LogicalCall | Delivery): LogicalCall | Delivery {
  if (!Status.guards.Running(call.status)) {
    throw new Error(`Cannot reject ${call.status._tag}`);
  }

  return "deliveryId" in call
    ? deliveryFailure(call, "No acknowledgement", true)
    : { ...call, status: queued };
}

export function abandon(call: LogicalCall): LogicalCall {
  return settled(call) ? call : { ...call, status: indeterminate };
}

export function recover(call: Delivery, budget: number): Delivery;
export function recover(call: LogicalCall, budget: number): LogicalCall;

export function recover(call: LogicalCall | Delivery, budget: number): LogicalCall | Delivery {
  const retry = call.attempt < budget;

  if ("deliveryId" in call) {
    if (DeliveryStatus.guards.Running(call.status)) {
      return deliveryFailure(call, "No acknowledgement before restart", retry);
    }

    if (DeliveryStatus.guards.Retrying(call.status) && !retry) {
      return deliveryFailure(call, call.status.error, false);
    }

    return call;
  }

  if (Status.guards.Suspended(call.status) || settled(call)) {
    return call;
  }

  return { ...call, status: retry ? queued : indeterminate };
}

// Stored rows as queries see them.
export function row({ logicalCallId, input, memoKey, status }: LogicalCall) {
  return { logicalCallId, input, memoKey, status };
}

export function dependencyRow(edge: Dependency) {
  const { parentLogicalCallId, physicalCallId, childLogicalCallId, request } = edge;
  return {
    parentLogicalCallId,
    physicalCallId,
    childLogicalCallId,
    functionId: request.functionId,
  };
}

export function inspect(
  fn: Fn.Logical,
  history: History,
  sources: Map<string, readonly unknown[]>,
) {
  const logicalCalls = [];
  const edges = [];

  for (const call of history.logicalCalls.values()) {
    if (call.functionId !== fn.id) {
      continue;
    }

    logicalCalls.push(row(call));
    edges.push(...(history.dependencies.get(call.logicalCallId) ?? []).map(dependencyRow));
  }

  sources.set(fn.logicalCalls.id, logicalCalls);
  sources.set(fn.physicalCalls.id, rows(fn.id, history));
  sources.set(fn.dependencies.id, edges);
}
