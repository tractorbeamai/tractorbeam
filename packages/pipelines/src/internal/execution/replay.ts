import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { EngineError } from "../engineError.ts";
import type { Call, Results, Suspended } from "../evaluation.ts";
import type * as Fn from "../fn.ts";
import type { Dependency } from "./logicalCall.ts";

/** The function and input of each child that a worker requested. */
export const requested = Effect.fnUntraced(function* (
  { calls }: typeof Suspended.Type,
  functions: ReadonlyMap<string, Fn.Logical>,
) {
  return yield* Effect.forEach(
    calls,
    Effect.fnUntraced(function* ({ functionId, input }) {
      const fn = functions.get(functionId);

      if (!fn) {
        return yield* EngineError.make({ cause: `Unknown child function: ${functionId}` });
      }

      const decode = fn.input.pipe(Schema.toType, Schema.toCodecJson, Schema.decodeEffect);
      return { functionId, input: yield* decode(input) };
    }),
    { concurrency: 1 },
  );
});

/** Keeps request order even when different inputs share a logical child. */
export const bind = (
  parentLogicalCallId: string,
  physicalCallId: string,
  { calls }: typeof Suspended.Type,
  children: readonly string[],
  // How many requests the parent made before.
  previous: number,
): readonly Dependency[] =>
  calls.map((request, index) => ({
    parentLogicalCallId,
    sequence: previous + index,
    physicalCallId,
    childLogicalCallId: children[index]!,
    request,
  }));

// A recorded outcome as its table encodes it, which is how a worker reads it too.
const Outcome = Schema.Union([
  Schema.TaggedStruct("Succeeded", { value: Schema.Json }),
  Schema.TaggedStruct("Failed", { error: Schema.Json }),
]);

const decodeOutcome = Schema.decodeUnknownEffect(Outcome);

/** The results that a replayed call reads for its earlier requests. */
export const results = (
  answers: readonly { readonly request: typeof Call.Type; readonly status: Schema.Json }[],
): Effect.Effect<typeof Results.Type, Schema.SchemaError> =>
  Effect.forEach(
    answers,
    ({ request, status }) =>
      Effect.map(decodeOutcome(status), (outcome) => ({
        ...request,
        result: Match.valueTags(outcome, {
          Succeeded: ({ value }) => Result.succeed(value),
          Failed: ({ error }) => Result.fail(error),
        }),
      })),
    { concurrency: 1 },
  );
