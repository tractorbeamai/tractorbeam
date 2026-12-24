import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { EngineError } from "../engine.ts";
import { from, type Query } from "../query/query.ts";
import type { Results, Suspended } from "./replay.ts";

export const logicalCallId = Schema.String.check(Schema.isUUID(4));
export const physicalCallId = Schema.String.check(Schema.isUUID(4));
export const executionFields = {
  physicalCallId,
  attempts: Schema.NonEmptyArray(
    Schema.Struct({
      logicalCallId,
      attempt: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
};

export const ParentSpan = Schema.Struct({
  traceId: Schema.String,
  spanId: Schema.String,
  sampled: Schema.Boolean,
});

// Logical IDs follow input order and survive regrouping. Each new physical call
// gets a fresh physical ID, even when it retries the exact same batch.
export class Execution extends Context.Service<
  Execution,
  Schema.Struct.Type<typeof executionFields>
>()(
  // Providers and handlers must agree on the public service key across SDK versions.
  // @effect-diagnostics-next-line deterministicKeys:off
  "@tractorbeam/pipelines/Execution",
) {}

export function physicalCalls<const Id extends string, O extends Schema.Top, E extends Schema.Top>(
  id: Id,
  output: O,
  error: E,
) {
  return {
    kind: "table",
    id,
    schema: Schema.Struct({
      physicalCallId,
      status: Schema.Literals(["running", "completed", "indeterminate"]),
      authorizedAt: Schema.DateTimeUtc,
      completedAt: Schema.Option(Schema.DateTimeUtc),
      calls: Schema.NonEmptyArray(
        Schema.Struct({
          logicalCallId,
          attempt: Schema.Int,
          result: Schema.Option(Schema.Result(output, error)),
        }),
      ),
    }),
  } as const;
}

export type Attempt = {
  logicalCallId: string;
  input: unknown;
  attempt: number;
  readyAt: number;
  trace: typeof ParentSpan.Type | undefined;
  results?: typeof Results.Type;
};

export type Measurement = { readonly resource: string; readonly amount: unknown };

export type Outcome = Data.TaggedEnum<{
  Replied: {
    readonly replies: readonly (Result.Result<unknown, unknown> | typeof Suspended.Type)[];
    readonly consumption?: readonly Measurement[];
  };
  Unknown: {};
  Rejected: { readonly error: EngineError };
}>;
export const Outcome = Data.taggedEnum<Outcome>();

export type Reply = Extract<Outcome, { _tag: "Replied" }>["replies"][number];

// The reply to the call at this position in its batch, if the worker sent one.
export const replyAt = (outcome: Outcome, index: number): Reply | undefined =>
  Outcome.$is("Replied")(outcome) ? outcome.replies[index] : undefined;

// What queries see, and the function it called.
export function PhysicalCall({ output, error }: { output: Schema.Top; error: Schema.Top }) {
  const { schema } = physicalCalls("", Schema.toType(output), Schema.toType(error));
  return Schema.Struct({ functionId: Schema.String, ...schema.fields });
}

export type PhysicalCall = ReturnType<typeof PhysicalCall>["Type"];
export const Stored = PhysicalCall({ output: Schema.Json, error: Schema.Json });
export type Running = PhysicalCall & { readonly status: "running" };

// How a physical call ended for one of its members. Undefined if nobody knows.
export function replyOf(
  { status }: Pick<PhysicalCall, "status">,
  { result }: Pick<PhysicalCall["calls"][number], "result">,
): Ended["reply"] {
  return status === "completed"
    ? Option.getOrElse(result, () => ({ _tag: "Suspended" as const }))
    : undefined;
}

export type Ended = {
  readonly reply: Result.Result<unknown, unknown> | { readonly _tag: "Suspended" } | undefined;
};

export function running(
  functionId: string,
  physicalCallId: string,
  authorizedAt: number,
  calls: Arr.NonEmptyReadonlyArray<Attempt>,
): Running {
  return {
    functionId,
    physicalCallId,
    authorizedAt: DateTime.makeUnsafe(authorizedAt),
    completedAt: Option.none(),
    status: "running",
    calls: Arr.map(calls, ({ logicalCallId, attempt }) => ({
      logicalCallId,
      attempt,
      result: Option.none(),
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
      completedAt: Option.some(DateTime.makeUnsafe(at)),
      calls: Arr.map(physicalCall.calls, (call, index) => ({
        ...call,
        result: Option.liftPredicate(replies[index], Result.isResult),
      })),
    }),
  });
}

// Stored calls as queries see them.
export const visible = (
  calls: Query<Omit<ReturnType<typeof PhysicalCall>["fields"], "functionId">>,
) =>
  from(calls).select((call) => ({
    physicalCallId: call.physicalCallId,
    status: call.status,
    authorizedAt: call.authorizedAt,
    completedAt: call.completedAt,
    calls: call.calls,
  }));
