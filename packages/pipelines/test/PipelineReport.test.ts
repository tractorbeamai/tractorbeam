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
} from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Sql } from "./sqlite.ts";

it.effect("a resource groups requests and observations independently across functions", () => {
  const ocr = Resource.make("OCR", { request: Schema.Struct({ pages: Schema.Int }) });
  const docs = Inbox.make("Docs", { initial: [{ pages: 7 }, { pages: 3 }] });

  const read = Fn.make("Read", {
    input: docs.schema,
    output: Schema.Int,
    resources: [ocr],
    batch: { maxSize: 2, maxWait: 0 },
    run: Effect.fnUntraced(function* (batch) {
      yield* ocr.recordUsage({ pages: 6 });
      yield* ocr.recordUsage({ pages: 2 });
      return batch.map((doc) => Result.succeed(doc.pages));
    }),
  });

  const cover = Fn.make("Cover", {
    input: Schema.Int,
    output: Schema.Int,
    resources: () => [ocr.request({ pages: 1 })],
    run: (n) => Effect.succeed(n),
  });

  const pipeline = Pipeline.make("Books", {
    inboxes: [docs],
    functions: [read, cover],
    resources: [ocr],
  });

  return Effect.gen(function* () {
    const service = yield* pipeline;
    yield* service.evaluate(Query.from(docs).select((doc) => ({ pages: read.call(doc) })));
    yield* service.evaluate(Query.from(docs).select((doc) => ({ page: cover.call(doc.pages) })));
    const calls = yield* service.evaluate(Query.from(ocr.physicalCalls).select((p) => p));
    expect(calls).toHaveLength(3);
    const batch = calls.find((p) => p.functionId === "Read")!;

    expect(batch).toMatchObject({
      status: { _tag: "Completed" },
      members: [
        { attempt: 1, request: { pages: 7 } },
        { attempt: 1, request: { pages: 3 } },
      ],
      usage: [{ pages: 6 }, { pages: 2 }],
    });

    for (const p of calls.filter((p) => p.functionId === "Cover")) {
      expect(p).toMatchObject({ members: [{ request: { pages: 1 } }], usage: [] });
    }

    const totals = yield* service.evaluate(
      Query.from(ocr.physicalCalls)
        .unnest((p) => ({ member: p.members }))
        .aggregate((p) => ({ pages: Query.sum(p.member.request.pages) })),
    );

    expect(totals).toEqual([{ pages: 12 }]);
    const usage = yield* service.evaluate(Query.from(ocr.usage).select((u) => u));

    expect(usage.toSorted((a, b) => a.sequence - b.sequence)).toEqual(
      batch.usage.map((amount, sequence) => ({
        physicalCallId: batch.physicalCallId,
        functionId: "Read",
        sequence,
        amount,
      })),
    );
  }).pipe(
    Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide([Sql, ocr.layer()]))),
  );
});

it.effect("queries each resource report once across retries and reopening", () =>
  Effect.gen(function* () {
    const model = Resource.make("Inference", {
      request: Schema.Struct({ estimate: Schema.Int }),
      usage: Schema.Struct({ tokens: Schema.Int, cached: Schema.NullOr(Schema.Int) }),
    });

    const ocr = Resource.make("OCR", { usage: Schema.Struct({ pages: Schema.Int }) });
    const documents = Inbox.make("Documents", { initial: [{ estimate: 20 }] });
    let calls = 0;

    const extract = Fn.make("Extract", {
      input: documents.schema,
      output: Schema.String,
      error: Schema.String,
      resources: [model, ocr],
      retry: { maxAttempts: 2, initialDelay: 0 },
      run: Effect.fnUntraced(function* () {
        if (++calls === 1) {
          yield* ocr.recordUsage({ pages: 3 });
          yield* model.recordUsage({ tokens: 9, cached: null });
          return yield* Effect.fail("invalid answer");
        }

        yield* model.recordUsage({ tokens: 7, cached: 0 });
        yield* model.recordUsage({ tokens: 7, cached: 0 });
        return "ok";
      }),
    });

    const pipeline = Pipeline.make("Extracts", {
      inboxes: [documents],
      functions: [extract],
      resources: [model, ocr],
    });

    const run = Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Query.from(documents).select((d) => ({ text: extract.call(d) })));
      const pages = yield* service.evaluate(Query.from(ocr.usage).select((c) => c.amount));
      expect(pages).toEqual([{ pages: 3 }]);
      const history = yield* service.evaluate(Query.from(model.physicalCalls).select((p) => p));

      expect(history.toSorted((a, b) => a.members[0].attempt - b.members[0].attempt)).toMatchObject(
        [
          { members: [{ attempt: 1, request: { estimate: 20 } }], usage: [{ tokens: 9 }] },
          {
            members: [{ attempt: 2, request: { estimate: 20 } }],
            usage: [{ tokens: 7 }, { tokens: 7 }],
          },
        ],
      );

      return yield* service.evaluate(
        Query.from(model.usage)
          .join(extract.physicalCalls, (c, p) => Query.eq(c.physicalCallId, p.physicalCallId))
          .unnest(({ right }) => ({ member: right.members }))
          .groupBy(({ member }) => ({ attempt: member.attempt }))
          .aggregate(({ left }) => ({
            tokens: Query.sum(left.amount.tokens),
            cached: Query.sum(left.amount.cached),
          })),
      );
    }).pipe(
      Effect.provide(
        LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide([model.layer(), ocr.layer()])),
      ),
      Pipeline.withReport,
    );

    const initial = yield* run;

    expect(initial.value.toSorted((a, b) => a.attempt - b.attempt)).toEqual([
      { attempt: 1, tokens: 9, cached: null },
      { attempt: 2, tokens: 14, cached: 0 },
    ]);

    expect(initial.report.usage).toHaveLength(4);
    const reopened = yield* run;
    expect(reopened.value).toEqual(initial.value);
    expect(reopened.report.usage).toEqual([]);
    expect(calls).toBe(2);
    const inspection = yield* LocalPipelineEngine.inspect(pipeline);

    expect(inspection.usage).toContainEqual({
      resource: "Inference",
      field: "cached",
      records: 3,
      measured: 2,
      total: 0,
    });
  }).pipe(Effect.provide(Sql)),
);

it.effect("inspection finds stored usage without the worker implementation", () =>
  Effect.gen(function* () {
    const meter = Resource.make("Pages/100%", {
      usage: Schema.Struct({ pages: Schema.Int, cents: Schema.NullOr(Schema.Int) }),
    });

    const docs = Inbox.make("Docs", { initial: [{ pages: 4 }] });
    const read = Fn.make("Read", { input: Schema.Int, output: Schema.Int });

    const worker = Worker.make(
      read.toLayer({
        resources: [meter],
        run: (pages) => Effect.as(meter.recordUsage({ pages, cents: null }), pages),
      }),
    );

    const replacement = Resource.make("NewMeter");

    const pipeline = Pipeline.make("Books/1", {
      inboxes: [docs],
      functions: [read],
      resources: [meter, replacement],
    });

    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Query.from(docs).select((doc) => ({ pages: read.call(doc.pages) })));

      const unused = yield* service.evaluate(
        Query.from(replacement.physicalCalls).select((c) => c),
      );

      expect(unused).toEqual([]);
    }).pipe(
      Effect.provide(
        pipeline.layer.pipe(
          Layer.provide(LocalPipelineEngine.layerSql(worker)),
          Layer.provide(meter.layer()),
        ),
      ),
    );

    const next = Worker.make(read.toLayer({ resources: [replacement], run: Effect.succeed }));

    const previous = yield* Effect.gen(function* () {
      const service = yield* pipeline;
      return yield* service.evaluate(Query.from(meter.physicalCalls).select((row) => row));
    }).pipe(
      Effect.provide(
        pipeline.layer.pipe(
          Layer.provide(LocalPipelineEngine.layerSql(next)),
          Layer.provide(replacement.layer()),
        ),
      ),
    );

    expect(previous).toMatchObject([{ functionId: "Read", usage: [{ pages: 4, cents: null }] }]);

    const inspection = yield* LocalPipelineEngine.inspect(pipeline);

    expect(inspection.usage).toEqual(
      expect.arrayContaining([
        { resource: meter.name, field: "pages", records: 1, measured: 1, total: 4 },
        { resource: meter.name, field: "cents", records: 1, measured: 0, total: null },
      ]),
    );
  }).pipe(Effect.provide(Sql)),
);

it.effect("reports same-named functions separately across pipelines", () => {
  const inputs = Inbox.make("Inputs", { initial: [{ text: "hello" }] });

  const size = Fn.make("Size", {
    input: Schema.String,
    output: Schema.Int,
    run: (text) => Effect.succeed(text.length),
  });

  const query = Query.from(inputs).select((r) => ({ size: size.call(r.text) }));

  const run = (name: string) => {
    const pipeline = Pipeline.make(name, { inboxes: [inputs], functions: [size] });
    return Effect.flatMap(pipeline, (service) => service.evaluate(query)).pipe(
      Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))),
    );
  };

  return Effect.gen(function* () {
    const { report } = yield* Pipeline.withReport(Effect.andThen(run("East"), run("West")));

    expect(report.functions).toMatchObject([
      { pipeline: "East", functionId: "Size", physicalCallsStarted: 1 },
      { pipeline: "West", functionId: "Size", physicalCallsStarted: 1 },
    ]);
  });
});

it.effect("reports a shared call and its retry live but not a reused answer after reopening", () =>
  Effect.gen(function* () {
    const events: Pipeline.Event[] = [];
    const observedAtInvocation: number[] = [];
    const requests = Inbox.make("Requests", { schema: Schema.Struct({ text: Schema.String }) });

    const size = Fn.make("Size", {
      input: Schema.String,
      output: Schema.Int,
      error: Schema.String,
      retry: { maxAttempts: 2, initialDelay: 0 },
      run: (text) =>
        Effect.gen(function* () {
          observedAtInvocation.push(events.length);

          if (observedAtInvocation.length === 1) {
            return yield* Effect.fail("private failure");
          }

          return text.length;
        }),
    });

    const sizes = View.make("Sizes", {
      query: Query.from(requests).select((r) => ({ size: size.call(r.text) })),
    });

    const pipeline = Pipeline.make("Measure", {
      inboxes: [requests],
      functions: [size],
      views: [sizes],
    });

    const row = { text: "private input" };

    const run = () =>
      Effect.gen(function* () {
        const service = yield* pipeline;
        yield* service.evaluate(requests.insert([row, row]));
        const snapshot = yield* service.snapshot(sizes);
        return snapshot.length;
      }).pipe(
        Effect.provide(LocalPipelineEngine.layerSql(pipeline)),
        Pipeline.onEvent((event) => Effect.sync(() => events.push(event))),
        Pipeline.onEvent(() => Effect.die("unavailable telemetry sink")),
        Pipeline.withReport,
      );

    const first = yield* run();
    expect(first.value).toBe(2);
    expect(observedAtInvocation).toEqual([1, 3]);

    expect(first.report).toMatchObject({
      functions: [{ functionId: "Size", physicalCallsStarted: 2, failureReplies: 1 }],
      usage: [],
      physicalCallsStarted: 2,
      physicalCallsFinished: 2,
      membersStarted: 2,
      retryMembersStarted: 1,
      successReplies: 1,
      failureReplies: 1,
      suspendedReplies: 0,
      membersWithoutReply: 0,
    });

    expect(events).toMatchObject([
      { _tag: "PhysicalCallStarted", pipeline: "Measure", functionId: "Size", batchSize: 1 },
      {
        _tag: "PhysicalCallFinished",
        physicalCallId: events[0]!.physicalCallId,
        failureReplies: 1,
      },
      { _tag: "PhysicalCallStarted", retryMembers: 1 },
      {
        _tag: "PhysicalCallFinished",
        physicalCallId: events[2]!.physicalCallId,
        successReplies: 1,
      },
    ]);

    const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(events);
    expect(json).not.toContain("private");

    const reopened = yield* run();
    expect(reopened.value).toBe(4);

    expect(reopened.report).toMatchObject({
      physicalCallsStarted: 0,
      functions: [],
      usage: [],
    });

    expect(events).toHaveLength(4);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("a defect keeps its reason, completion and usage after reopening", () =>
  Effect.gen(function* () {
    const meter = Resource.make("Meter", { usage: Schema.Struct({ pages: Schema.Int }) });
    const other = Resource.make("Other", { usage: Schema.Struct({ pages: Schema.Int }) });
    const docs = Inbox.make("Docs", { schema: Schema.Struct({ id: Schema.Int }) });

    const read = Fn.make("Read", {
      input: Schema.Int,
      output: Schema.Int,
      resources: [meter],
      run: (id) =>
        id === 1
          ? Effect.andThen(meter.recordUsage({ pages: 4 }), Effect.die("torn page"))
          : Effect.as(other.recordUsage({ pages: 1 }), id),
    });

    const reads = View.make("Reads", {
      query: Query.from(docs).select((doc) => ({ id: read.call(doc.id) })),
    });

    const pipeline = Pipeline.make("Books", {
      inboxes: [docs],
      functions: [read],
      views: [reads],
      resources: [meter],
    });

    const Engine = LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(meter.layer()));

    const history = Effect.gen(function* () {
      const service = yield* pipeline;

      return yield* service.evaluate(
        Query.from(read.physicalCalls)
          .join(meter.physicalCalls, (p, m) => Query.eq(p.physicalCallId, m.physicalCallId))
          .select(({ left, right }) => ({
            status: left.status,
            completedAt: left.completedAt,
            usage: right.usage,
          })),
      );
    });

    const live = yield* Effect.gen(function* () {
      const service = yield* pipeline;
      const torn = yield* Effect.flip(service.evaluate(docs.insert([{ id: 1 }])));

      expect(torn).toMatchObject({
        reason: { _tag: "Stopped", functionId: "Read", reason: "torn page" },
      });

      yield* Effect.flip(service.evaluate(docs.insert([{ id: 2 }])));
      return yield* history;
    }).pipe(Effect.provide(Engine), Pipeline.withReport);

    expect(live.report.usage).toMatchObject([{ resource: "Meter", amount: { pages: 4 } }]);

    expect(live.value.toSorted((a, b) => b.usage.length - a.usage.length)).toMatchObject([
      {
        status: { _tag: "Rejected", reason: "torn page" },
        completedAt: { _tag: "Some" },
        usage: [{ pages: 4 }],
      },
      {
        status: {
          _tag: "Rejected",
          reason: expect.stringContaining("Read must list Other in resources"),
        },
        completedAt: { _tag: "Some" },
        usage: [],
      },
    ]);

    const reopened = yield* history.pipe(Effect.provide(Engine));
    expect(reopened).toEqual(live.value);
  }).pipe(Effect.provide(Sql)),
);
