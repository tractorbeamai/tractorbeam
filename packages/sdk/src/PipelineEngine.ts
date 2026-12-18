import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import type { Pipeline } from "./Pipeline.ts";
import type { Change, Fields, Query } from "./Query.ts";

export const EngineError = Schema.TaggedStruct("EngineError", {
  cause: Schema.Unknown,
});
export type EngineError = typeof EngineError.Type;

export type Snapshot<A> = { readonly frontier: string; readonly rows: readonly A[] };
export type Frame<A> = { readonly frontier: string; readonly changes: readonly Change<A>[] };
export type InvalidFrontier = { readonly _tag: "InvalidFrontier" };
type ReadError = EngineError | Schema.SchemaError;

// Bound to one registered revision. Its engine chooses how to lower schemas
// and plans. A backend that runs in process need never serialize either.
export interface PipelineHandle {
  readonly append: <A>(
    inbox: { kind: "inbox"; id: string; schema: Schema.Schema<A> },
    id: string,
    rows: readonly NoInfer<A>[],
  ) => Effect.Effect<string, EngineError>;
  // One-shot demand can run workers. Only snapshot and subscribe are passive.
  readonly collect: <F extends Fields>(
    query: Query<F>,
  ) => Effect.Effect<readonly Schema.Struct.Type<F>[], ReadError>;
  readonly snapshot: <F extends Fields>(
    query: Query<F>,
  ) => Effect.Effect<Snapshot<Schema.Struct.Type<F>>, ReadError>;
  // Resume state by net changes. For every occurrence, query immutable event rows.
  readonly subscribe: <F extends Fields>(
    query: Query<F>,
    after: string,
  ) => Stream.Stream<Frame<Schema.Struct.Type<F>>, ReadError | InvalidFrontier>;
}

// Like WorkflowEngine.register, this is where a backend takes responsibility
// for planning, admission, dispatch and recovery. A remote engine may do all
// four elsewhere. Neither its storage nor its worker transport is an SDK port.
export class PipelineEngine extends Context.Service<
  PipelineEngine,
  {
    readonly register: (
      pipeline: Pipeline,
      revision: string,
    ) => Effect.Effect<PipelineHandle, EngineError>;
  }
>()("@tractorbeam/sdk/PipelineEngine") {}
