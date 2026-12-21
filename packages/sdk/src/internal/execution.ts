import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Fn from "./fn.ts";
import type { EngineError } from "./pipelineEngine.ts";
import { Call, type Results, Suspended } from "./workerProtocol.ts";

export type Attempt = {
  logicalCallId: string;
  input: unknown;
  attempt: number;
  delay: number;
  results?: typeof Results.Type;
};

export type Outcome = Data.TaggedEnum<{
  Replied: {
    readonly replies: readonly (Result.Result<unknown, unknown> | typeof Suspended.Type)[];
  };
  Unknown: {};
  Rejected: { readonly cause: Cause.Cause<EngineError> };
}>;
export const Outcome = Data.taggedEnum<Outcome>();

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

  const fields = {
    functionId: Schema.String,
    physicalCallId: Schema.String,
    authorizedAt: Schema.Finite,
  };

  const member = { logicalCallId: Schema.String, attempt: Schema.Int };

  const unfinished = {
    ...fields,
    completedAt: Schema.Undefined,
    calls: Schema.NonEmptyArray(Schema.Struct({ ...member, reply: Schema.Undefined })),
  };

  return Schema.Union([
    Schema.Struct({ ...unfinished, status: Schema.Literal("running") }),
    Schema.Struct({ ...unfinished, status: Schema.Literal("indeterminate") }),
    Schema.Struct({
      ...fields,
      status: Schema.Literal("completed"),
      completedAt: Schema.Finite,
      calls: Schema.NonEmptyArray(Schema.Struct({ ...member, reply })),
    }),
  ]).pipe(Schema.toTaggedUnion("status"));
}

export type PhysicalCall = ReturnType<typeof PhysicalCall>["Type"];
export type Running = Extract<PhysicalCall, { status: "running" }>;

export function running(
  functionId: string,
  physicalCallId: string,
  authorizedAt: number,
  calls: Arr.NonEmptyReadonlyArray<Attempt>,
): Running {
  return {
    functionId,
    physicalCallId,
    authorizedAt,
    completedAt: undefined,
    status: "running",
    calls: Arr.map(calls, ({ logicalCallId, attempt }) => ({
      logicalCallId,
      attempt,
      reply: undefined,
    })),
  };
}

export function finish(physical: Running, outcome: Outcome, at: number): PhysicalCall {
  const unknown = (): PhysicalCall => ({ ...physical, status: "indeterminate" });

  return Outcome.$match(outcome, {
    Unknown: unknown,
    Rejected: unknown,
    Replied: ({ replies }): PhysicalCall => ({
      ...physical,
      status: "completed",
      completedAt: at,
      calls: Arr.map(physical.calls, (call, index) => ({ ...call, reply: replies[index]! })),
    }),
  });
}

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

export type Retry = NonNullable<Fn.ExecutionOptions["retry"]>;
export const delay = (policy: Retry, attempt: number) =>
  attempt > 1
    ? Math.min(
        Duration.toMillis(policy.maxDelay ?? Duration.infinity),
        Duration.toMillis(policy.initialDelay ?? 0) * (policy.multiplier ?? 2) ** (attempt - 2),
      )
    : 0;

function ordinal(call: LogicalCall) {
  const advance = () => call.attempt + 1;
  const idle = () => undefined;
  return Status.match(call.status, {
    Queued: advance,
    Retrying: advance,
    Suspended: () => call.attempt,
    Running: idle,
    Succeeded: idle,
    Failed: idle,
    Indeterminate: idle,
  });
}

export function next(call: LogicalCall, retry: Retry, history: History): Attempt | undefined {
  const attempt = ordinal(call);

  if (attempt === undefined) {
    return;
  }

  const { logicalCallId, input } = call;

  if (Status.guards.Suspended(call.status)) {
    // Earlier results are replayed but must not wake the parent again.
    const edges = history.dependencies.get(logicalCallId)!;
    const latest = edges.at(-1)!.physicalCallId;

    if (
      !edges.some(
        ({ physicalCallId, childLogicalCallId }) =>
          physicalCallId === latest && settled(history.logical.get(childLogicalCallId)!),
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

export function start(call: LogicalCall): LogicalCall {
  const attempt = ordinal(call);

  if (attempt === undefined) {
    throw new Error(`Cannot start ${call.status._tag}`);
  }

  return { ...call, attempt, status: Status.cases.Running.make({}) };
}

export function settle(
  call: LogicalCall,
  reply: PhysicalCall["calls"][number]["reply"],
  budget: number,
): LogicalCall {
  if (!Status.guards.Running(call.status)) {
    throw new Error(`Cannot settle ${call.status._tag}`);
  }

  if (call.attempt < budget && (!reply || Predicate.isTagged(reply, "Failure"))) {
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

export function reject(call: LogicalCall): LogicalCall {
  if (!Status.guards.Running(call.status)) {
    throw new Error(`Cannot reject ${call.status._tag}`);
  }

  return { ...call, status: queued };
}

export function abandon(call: LogicalCall): LogicalCall {
  return settled(call) ? call : { ...call, status: indeterminate };
}

export function recover(call: LogicalCall, budget: number): LogicalCall {
  const restore = () => ({ ...call, status: call.attempt < budget ? queued : indeterminate });
  const keep = () => call;
  return Status.match(call.status, {
    Queued: restore,
    Retrying: restore,
    Running: restore,
    Suspended: keep,
    Succeeded: keep,
    Failed: keep,
    Indeterminate: keep,
  });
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
