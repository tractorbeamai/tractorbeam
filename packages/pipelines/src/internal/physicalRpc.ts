import type * as Arr from "effect/Array";
import type * as Result from "effect/Result";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import type { Results, Suspended } from "./evaluation.ts";
import { executionFields } from "./execution.ts";

// The engine chose an invalid batch, or the handler broke the one-output-per-input rule.
export class Rejected extends Schema.TaggedError<Rejected>(
  "@tractorbeam/pipelines/WorkerProtocol/Rejected",
)("Rejected", { reason: Schema.Literals(["InvalidBatch", "WrongResultCount"]) }) {}

// One RPC represents one physical call. The engine retains the ordered
// mapping to logical calls, even if a retry splits the batch across workers.
// The engine sends domain values, so the payload and replies use type schemas:
// input transformations (e.g. parsing an inbox envelope) must not run again
// when the transport decodes the request.
export type PhysicalRpc<
  N extends string = string,
  I extends Schema.Top = Schema.Top,
  O = unknown,
  E = unknown,
> = Rpc.Rpc<
  N,
  Schema.Codec<
    Schema.Struct.Type<typeof executionFields> & {
      readonly results?: typeof Results.Type | undefined;
      readonly inputs: Arr.NonEmptyReadonlyArray<I["Type"]>;
    }
  >,
  Schema.Codec<readonly (Result.Result<O, E> | typeof Suspended.Type)[]>,
  typeof Rejected
>;

export function batchRpc<const N extends string, I extends Schema.Top, O, E>(
  name: N,
  fn: {
    input: I;
    output: Schema.Schema<O>;
    error: Schema.Schema<E>;
  },
) {
  return Rpc.make(name, {
    payload: {
      ...executionFields,
      results: Schema.optionalKey(Schema.Never),
      inputs: fn.input.pipe(Schema.toType, Schema.NonEmptyArray),
    },
    success: Schema.Array(Schema.Result(Schema.toType(fn.output), Schema.toType(fn.error))),
    error: Rejected,
  });
}

// RPC tags are invariant. A deployment may contain any mix of literal tags.
export type Procedure = PhysicalRpc<any>;
