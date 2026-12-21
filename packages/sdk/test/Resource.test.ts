import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import {
  Fn,
  Inbox,
  LocalPipelineEngine,
  Pipeline,
  Query,
  Resource,
  View,
  Worker,
} from "@tractorbeam/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

const GPU = Resource.make("GPU");
const jobs = Inbox.make("Jobs", { schema: Schema.Struct({ id: Schema.Int }) });

for (const backend of ["memory", "sql"]) {
  for (const limit of [1, 2]) {
    it.effect(`${backend} admits only ${limit} physical calls before a GPU slot is released`, () =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();

        const render = Fn.make("Render", {
          input: Schema.Int,
          output: Schema.Int,
          resources: [GPU],
          run: (id) => Effect.as(Deferred.await(release), id),
        });

        const results = View.make("Results", {
          query: Query.from(jobs).select((row) => ({ id: render.call(row.id) })),
        });

        const pipeline = Pipeline.make("RenderJobs", {
          inboxes: [jobs],
          functions: [render],
          views: [results],
          outboxes: [],
        });

        const Local =
          backend === "memory"
            ? LocalPipelineEngine.layerMemory(pipeline)
            : pipeline.layer.pipe(
                Layer.provide(LocalPipelineEngine.layerSql(Worker.make(render))),
                Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
              );

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
          const done = yield* service.evaluate(jobs.insert(rows), { id: "batch", wait: false });
          yield* TestClock.adjust(0);

          const calls = yield* service.evaluate(
            Query.from(render.physicalCalls).select((row) => ({ status: row.status })),
          );

          expect(calls).toEqual(Array(limit).fill({ status: "running" }));
          yield* Deferred.succeed(release, undefined);
          yield* done;
          const snapshot = yield* service.snapshot(results);
          expect(snapshot.rows).toEqual(rows);
        }).pipe(
          Effect.provide(Local.pipe(Layer.provide(GPU.layer(Resource.maxConcurrency(limit))))),
        );
      }),
    );
  }
}

it("rejects policies that read unrelated tables", () => {
  expect(() =>
    GPU.layer(Resource.policy(() => Query.from(jobs).select((j) => ({ score: j.id })))),
  ).toThrow(/only read this resource/);
});

for (const [problem, policy, output] of [
  ["invalid worker reply", Resource.maxConcurrency(1), 1.5],
  [
    "empty decision",
    Resource.policy(({ active }) => Query.from(active).select((a) => ({ score: a.grant }))),
    1,
  ],
] as const) {
  it.effect(`${problem} fails the evaluation instead of leaving it waiting for a lease`, () => {
    const render = Fn.make("Render", {
      input: Schema.Int,
      output: Schema.Int,
      resources: [GPU],
      run: () => Effect.succeed(output),
    });

    const pipeline = Pipeline.make("InvalidReply", {
      inboxes: [jobs],
      functions: [render],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(jobs.insert([{ id: 1 }]), { id: "batch" });
      const query = Query.from(jobs).select((row) => ({ id: render.call(row.id) }));
      const failure = yield* Effect.flip(service.evaluate(query));
      expect(failure._tag).toBe("EngineError");
    }).pipe(
      Effect.provide(
        LocalPipelineEngine.layerMemory(pipeline).pipe(Layer.provide(GPU.layer(policy))),
      ),
    );
  });
}
