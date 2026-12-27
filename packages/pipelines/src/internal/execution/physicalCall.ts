import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import type * as Result from "effect/Result";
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
      status: Schema.TaggedUnion({ Running: {}, Completed: {}, Indeterminate: {} }),
      authorizedAt: Schema.DateTimeUtc,
      completedAt: Schema.Option(Schema.DateTimeUtc),
      attempts: Schema.NonEmptyArray(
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
    readonly usage?: readonly Measurement[];
  };
  Unknown: {};
  Rejected: { readonly error: EngineError; readonly usage?: readonly Measurement[] };
}>;
export const Outcome = Data.taggedEnum<Outcome>();

export type Reply = Extract<Outcome, { _tag: "Replied" }>["replies"][number];

// The reply to the attempt at this position in its batch, if the worker sent one.
export const replyAt = (outcome: Outcome, index: number): Reply | undefined =>
  Outcome.$is("Replied")(outcome) ? outcome.replies[index] : undefined;

// What queries see, and the function it called.
export function PhysicalCall({ output, error }: { output: Schema.Top; error: Schema.Top }) {
  const { schema } = physicalCalls("", Schema.toType(output), Schema.toType(error));
  return Schema.Struct({ functionId: Schema.String, ...schema.fields });
}

export const Stored = PhysicalCall({ output: Schema.Json, error: Schema.Json });

/** A physical call that a worker hasn't reported on. */
export type Running = {
  readonly functionId: string;
  readonly physicalCallId: string;
  readonly authorizedAt: DateTime.Utc;
  readonly attempts: Execution["Service"]["attempts"];
};

export const running = (
  functionId: string,
  physicalCallId: string,
  authorizedAt: number,
  attempts: Arr.NonEmptyReadonlyArray<Attempt>,
): Running => ({
  functionId,
  physicalCallId,
  authorizedAt: DateTime.makeUnsafe(authorizedAt),
  attempts: Arr.map(attempts, ({ logicalCallId, attempt }) => ({ logicalCallId, attempt })),
});

// Stored physical calls as queries see them.
export const visible = (
  stored: Query<Omit<ReturnType<typeof PhysicalCall>["fields"], "functionId">>,
) =>
  from(stored).select(({ physicalCallId, status, authorizedAt, completedAt, attempts }) => ({
    physicalCallId,
    status,
    authorizedAt,
    completedAt,
    attempts,
  }));
