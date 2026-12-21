import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Fn from "./fn.ts";
import type { Attempt, History } from "./invocation.ts";
import type { EngineError } from "./pipelineEngine.ts";
import { Suspended } from "./workerProtocol.ts";

export type Outcome = Data.TaggedEnum<{
  Replied: {
    readonly replies: readonly (Result.Result<unknown, unknown> | typeof Suspended.Type)[];
  };
  Unknown: {};
  Rejected: { readonly cause: Cause.Cause<EngineError> };
}>;
export const Outcome = Data.taggedEnum<Outcome>();

export function Execution(fn: Pick<Fn.Logical, "output" | "error">) {
  const reply = Schema.Union([
    Schema.Result(Schema.toType(fn.output), Schema.toType(fn.error)),
    Suspended,
  ]);

  const fields = {
    functionId: Schema.String,
    executionId: Schema.String,
    authorizedAt: Schema.Finite,
  };

  const members = <S extends Schema.Top>(reply: S) =>
    Schema.NonEmptyArray(
      Schema.Struct({ invocationId: Schema.String, attempt: Schema.Int, reply }).pipe(
        Schema.encodeKeys({ invocationId: "logicalCallId" }),
      ),
    );

  const keys = { executionId: "physicalCallId", invocations: "calls" } as const;

  const unfinished = {
    ...fields,
    completedAt: Schema.Undefined,
    invocations: members(Schema.Undefined),
  };

  return Schema.Union([
    Schema.Struct({ ...unfinished, status: Schema.Literal("running") }).pipe(
      Schema.encodeKeys(keys),
    ),
    Schema.Struct({ ...unfinished, status: Schema.Literal("indeterminate") }).pipe(
      Schema.encodeKeys(keys),
    ),
    Schema.Struct({
      ...fields,
      status: Schema.Literal("completed"),
      completedAt: Schema.Finite,
      invocations: members(reply),
    }).pipe(Schema.encodeKeys(keys)),
  ]);
}

export type Execution = ReturnType<typeof Execution>["Type"];
export type Running = Extract<Execution, { status: "running" }>;

export function running(
  functionId: string,
  executionId: string,
  authorizedAt: number,
  invocations: Arr.NonEmptyReadonlyArray<Attempt>,
): Running {
  return {
    functionId,
    executionId,
    authorizedAt,
    completedAt: undefined,
    status: "running",
    invocations: Arr.map(invocations, ({ invocationId, attempt }) => ({
      invocationId,
      attempt,
      reply: undefined,
    })),
  };
}

export function finish(execution: Running, outcome: Outcome, at: number): Execution {
  const unknown = (): Execution => ({ ...execution, status: "indeterminate" });

  return Outcome.$match(outcome, {
    Unknown: unknown,
    Rejected: unknown,
    Replied: ({ replies }): Execution => ({
      ...execution,
      status: "completed",
      completedAt: at,
      invocations: Arr.map(execution.invocations, (call, index) => ({
        ...call,
        reply: replies[index]!,
      })),
    }),
  });
}

export function rows(id: string, history: History) {
  const executions = [];

  for (const call of history.executions.values()) {
    if (call.functionId !== id) {
      continue;
    }

    executions.push({
      executionId: call.executionId,
      status: call.status,
      authorizedAt: DateTime.makeUnsafe(call.authorizedAt),
      completedAt:
        call.completedAt === undefined
          ? Option.none()
          : Option.some(DateTime.makeUnsafe(call.completedAt)),
      invocations: call.invocations.map(({ invocationId, attempt, reply }) => ({
        invocationId,
        attempt,
        result: Result.isResult(reply) ? Option.some(reply) : Option.none(),
      })),
    });
  }

  return executions;
}
