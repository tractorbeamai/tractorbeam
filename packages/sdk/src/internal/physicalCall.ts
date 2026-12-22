import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Fn from "./fn.ts";
import type { Attempt, History } from "./logicalCall.ts";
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

  const members = <S extends Schema.Top>(reply: S) =>
    Schema.NonEmptyArray(
      Schema.Struct({ logicalCallId: Schema.String, attempt: Schema.Int, reply }),
    );

  const unfinished = {
    ...fields,
    completedAt: Schema.Undefined,
    calls: members(Schema.Undefined),
  };

  return Schema.Union([
    Schema.Struct({ ...unfinished, status: Schema.Literal("running") }),
    Schema.Struct({ ...unfinished, status: Schema.Literal("indeterminate") }),
    Schema.Struct({
      ...fields,
      status: Schema.Literal("completed"),
      completedAt: Schema.Finite,
      calls: members(reply),
    }),
  ]);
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

export function finish(physicalCall: Running, outcome: Outcome, at: number): PhysicalCall {
  const unknown = (): PhysicalCall => ({ ...physicalCall, status: "indeterminate" });

  return Outcome.$match(outcome, {
    Unknown: unknown,
    Rejected: unknown,
    Replied: ({ replies }): PhysicalCall => ({
      ...physicalCall,
      status: "completed",
      completedAt: at,
      calls: Arr.map(physicalCall.calls, (call, index) => ({
        ...call,
        reply: replies[index]!,
      })),
    }),
  });
}

export function rows(id: string, history: History) {
  const physicalCalls = [];

  for (const call of history.physicalCalls.values()) {
    if (call.functionId !== id) {
      continue;
    }

    physicalCalls.push({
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

  return physicalCalls;
}
