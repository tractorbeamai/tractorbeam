import { type Fn, Inbox, Pipeline, Query, View } from "@tractorbeam/pipelines";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";

import { layerAssignments } from "../src/internal/local/engine.ts";
import { Control, type AnyRpc } from "../src/internal/worker/protocol.ts";
import { Bindings, Resources, type Worker } from "../src/internal/worker/worker.ts";
import { Storage } from "./sqlite.ts";

export const makeQueue = Effect.fnUntraced(function* <R extends AnyRpc, Id extends string>(
  source: Worker<R, never, never, Id>,
  storage = Storage,
) {
  const host = yield* Layer.build(layerAssignments(source).pipe(Layer.provide(storage)));
  let sequence = 0;

  // Each insert waits only for its own wave. All pipelines share the same worker slots and budgets.
  const submit = <
    N extends Rpc.Tag<R>,
    I extends Schema.Top,
    O extends Schema.Top,
    E extends Schema.Top,
  >(
    fn: Fn.Fn<N, I, O, E>,
    inputs: readonly I["Type"][],
  ) =>
    Effect.gen(function* () {
      const jobs = Inbox.make("Jobs", {
        schema: Schema.Struct({ input: fn.input as Schema.Schema<I["Type"]> }),
      });

      const results = View.make("Results", {
        query: Query.from(jobs).select((row) => ({ value: fn.call(row.input) })),
      });

      const pipeline = Pipeline.make(`Wave${sequence++}`, {
        inboxes: [jobs],
        functions: [fn],
        views: [results],
        outboxes: [],
        resources: source[Bindings].get(fn.id)![Resources],
      });

      const context = yield* Layer.build(pipeline.layer).pipe(Effect.provideContext(host));
      const service = Context.get(context, pipeline);

      const receipt = yield* service.evaluate(jobs.insert(inputs.map((input) => ({ input }))), {
        wait: false,
      });

      const done = receipt.pipe(
        Effect.andThen(
          service.evaluate(Query.from(fn.logicalCalls).select((row) => ({ status: row.status }))),
        ),
        Effect.map((rows) => rows.map(({ status }) => status)),
      );

      return { done };
    });

  const client = yield* RpcTest.makeClient(Control).pipe(Effect.provideContext(host));
  return { client, submit };
});
