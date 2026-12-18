import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as Pipeline from "./Pipeline.ts";
import type { Change } from "./Query.ts";

export const EngineError = Schema.TaggedStruct("EngineError", {
  cause: Schema.Unknown,
});
export type EngineError = typeof EngineError.Type;

export type Snapshot<A> = { readonly frontier: string; readonly rows: readonly A[] };
export type Frame<A> = { readonly frontier: string; readonly changes: readonly Change<A>[] };
export type InvalidFrontier = { readonly _tag: "InvalidFrontier" };

// Like WorkflowEngine.register, this is where a backend takes responsibility
// for planning, admission, dispatch and recovery. A remote engine may do all
// four elsewhere. Neither its storage nor its worker transport is an SDK port.
export class PipelineEngine extends Context.Service<
  PipelineEngine,
  {
    readonly register: (plan: Pipeline.Plan) => Effect.Effect<Pipeline.Service, EngineError>;
  }
>()("@tractorbeam/sdk/PipelineEngine") {}
