import * as Duration from "effect/Duration";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { Status as DeliveryStatus } from "../Outbox.ts";
import { type Execution, rows } from "./execution.ts";
import * as Fn from "./fn.ts";
import type { Delivery } from "./outbox.ts";
import { Call, type Results } from "./workerProtocol.ts";

export type Attempt = {
  invocationId: string;
  input: unknown;
  attempt: number;
  delay: number;
  results?: typeof Results.Type;
};

export function Invocation(fn: Fn.Logical) {
  return Schema.Struct({
    functionId: Schema.String,
    input: Schema.toType(fn.input),
    memoKey: Schema.String,
    since: Schema.UndefinedOr(Schema.Int),
    invocationId: Schema.String,
    attempt: Schema.Int,
    status: Fn.status(Schema.toType(fn.output), Schema.toType(fn.error)),
  }).pipe(Schema.encodeKeys({ invocationId: "logicalCallId" }));
}

export type Invocation = ReturnType<typeof Invocation>["Type"];

export const Dependency = Schema.Struct({
  parentInvocationId: Schema.String,
  executionId: Schema.String,
  childInvocationId: Schema.String,
  request: Call,
}).pipe(
  Schema.encodeKeys({
    parentInvocationId: "parentLogicalCallId",
    childInvocationId: "childLogicalCallId",
    executionId: "physicalCallId",
  }),
);
export type Dependency = typeof Dependency.Type;

export type History = {
  invocations: Map<string, Invocation>;
  executions: Map<string, Execution>;
  dependencies: Map<string, readonly Dependency[]>;
};

export const Status = Fn.status(Schema.Unknown, Schema.Unknown);
export const queued = Status.cases.Queued.make({});
const indeterminate = Status.cases.Indeterminate.make({});
const terminal = Status.isAnyOf(["Succeeded", "Failed", "Indeterminate"]);

export function settled({ status }: Invocation) {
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

function ordinal(call: Invocation | Delivery) {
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
  call: Invocation | Delivery,
  retry: Retry,
  history: History,
): Attempt | undefined {
  const attempt = ordinal(call);

  if (attempt === undefined) {
    return;
  }

  const { invocationId, input } =
    "deliveryId" in call
      ? {
          invocationId: call.deliveryId,
          input: { deliveryId: call.deliveryId, changes: call.changes },
        }
      : call;

  if (Status.guards.Suspended(call.status)) {
    // Earlier results are replayed but must not wake the parent again.
    const edges = history.dependencies.get(invocationId)!;
    const latest = edges.at(-1)!.executionId;

    if (
      !edges.some(
        ({ executionId, childInvocationId }) =>
          executionId === latest && settled(history.invocations.get(childInvocationId)!),
      )
    ) {
      return;
    }

    return { invocationId, input, attempt, delay: 0 };
  }

  if (attempt > retry.maxAttempts) {
    return;
  }

  return { invocationId, input, attempt, delay: delay(retry, attempt) };
}

export function start(call: Delivery): Delivery;
export function start(call: Invocation): Invocation;

export function start(call: Invocation | Delivery): Invocation | Delivery {
  const attempt = ordinal(call);

  if (attempt === undefined) {
    throw new Error(`Cannot start ${call.status._tag}`);
  }

  return { ...call, attempt, status: Status.cases.Running.make({}) };
}

type Reply = Execution["invocations"][number]["reply"];
export function settle(call: Delivery, reply: Reply, budget: number): Delivery;
export function settle(call: Invocation, reply: Reply, budget: number): Invocation;

export function settle(
  call: Invocation | Delivery,
  reply: Reply,
  budget: number,
): Invocation | Delivery {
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
export function reject(call: Invocation): Invocation;

export function reject(call: Invocation | Delivery): Invocation | Delivery {
  if (!Status.guards.Running(call.status)) {
    throw new Error(`Cannot reject ${call.status._tag}`);
  }

  return "deliveryId" in call
    ? deliveryFailure(call, "No acknowledgement", true)
    : { ...call, status: queued };
}

export function abandon(call: Invocation): Invocation {
  return settled(call) ? call : { ...call, status: indeterminate };
}

export function recover(call: Delivery, budget: number): Delivery;
export function recover(call: Invocation, budget: number): Invocation;

export function recover(call: Invocation | Delivery, budget: number): Invocation | Delivery {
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

export function inspect(
  fn: Fn.Logical,
  history: History,
  sources: Map<string, readonly unknown[]>,
) {
  const invocations = [];
  const edges = [];

  for (const { functionId, invocationId, input, memoKey, status } of history.invocations.values()) {
    if (functionId !== fn.id) {
      continue;
    }

    invocations.push({ invocationId, input, memoKey, status });

    for (const { request, ...edge } of history.dependencies.get(invocationId) ?? []) {
      edges.push({ ...edge, functionId: request.functionId });
    }
  }

  sources.set(fn.invocations.id, invocations);
  sources.set(fn.executions.id, rows(fn.id, history));
  sources.set(fn.dependencies.id, edges);
}
