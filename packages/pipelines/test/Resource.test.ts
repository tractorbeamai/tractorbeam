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
} from "@tractorbeam/pipelines";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { Sql } from "./sqlite.ts";

const GPU = Resource.make("GPU");
const jobs = Inbox.make("Jobs", { schema: Schema.Struct({ id: Schema.Int }) });

it("rejects a token bucket with a zero refill window", () => {
  expect(() =>
    Resource.tokenBucket<{ tokens: typeof Schema.Finite }>({
      limit: 2,
      window: 0,
      tokens: (request) => request.tokens,
    }),
  ).toThrow(RangeError);
});

it.each([0, 1.5])("rejects a resource limit of %d", (limit) => {
  expect(() => Resource.maxConcurrency(limit)).toThrow(RangeError);
  expect(() => Resource.maxRequests(limit, "1 second")).toThrow(RangeError);

  expect(() =>
    Resource.tokenBucket<{ tokens: typeof Schema.Finite }>({
      limit,
      window: "1 second",
      tokens: (request) => request.tokens,
    }),
  ).toThrow(RangeError);
});

it.effect.each(["policy", "function"])("rejects a second GPU declaration in a %s", (source) =>
  Effect.gen(function* () {
    const other = Resource.make("GPU");

    const render = Fn.make("Render", {
      input: Schema.Int,
      output: Schema.Int,
      resources: [GPU],
      run: Effect.succeed,
    });

    const encode = Fn.make("Encode", {
      input: Schema.Int,
      output: Schema.Int,
      resources: [other],
      run: Effect.succeed,
    });

    const engine =
      source === "policy"
        ? LocalPipelineEngine.layerSql(Worker.make(render)).pipe(Layer.provide(other.layer()))
        : LocalPipelineEngine.layerSql(Worker.make(render, encode)).pipe(
            Layer.provide(GPU.layer()),
          );

    const exit = yield* Layer.build(engine).pipe(Effect.provide(Sql), Effect.exit);

    expect(Exit.isFailure(exit) && exit.cause.toString()).toContain(
      "Conflicting resource declarations",
    );
  }),
);

for (const limit of [1, 2]) {
  it.effect(`admits only ${limit} physical calls before a GPU slot is released`, () =>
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
        resources: [GPU],
        views: [results],
        outboxes: [],
      });

      yield* Effect.gen(function* () {
        const service = yield* pipeline;
        const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
        const done = yield* service.evaluate(jobs.insert(rows), { wait: false });
        yield* TestClock.adjust(0);

        const calls = yield* service.evaluate(
          Query.from(render.physicalCalls).select((row) => ({ status: row.status })),
        );

        expect(calls).toEqual(Array(limit).fill({ status: { _tag: "Running" } }));
        yield* Deferred.succeed(release, undefined);
        yield* done;
        const snapshot = yield* service.snapshot(results);
        expect(snapshot).toEqual(rows);
      }).pipe(
        Effect.provide(
          LocalPipelineEngine.layerSql(pipeline).pipe(
            Layer.provide([Sql, GPU.layer(Resource.maxConcurrency(limit))]),
          ),
        ),
      );
    }),
  );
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
    Resource.policy(({ running }) => Query.from(running).select((a) => ({ score: a.startedAt }))),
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
      resources: [GPU],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(jobs.insert([{ id: 1 }]));
      const query = Query.from(jobs).select((row) => ({ id: render.call(row.id) }));
      const failure = yield* Effect.flip(service.evaluate(query));
      expect(failure._tag).toBe("EngineError");
    }).pipe(
      Effect.provide(
        LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide([Sql, GPU.layer(policy)])),
      ),
    );
  });
}
