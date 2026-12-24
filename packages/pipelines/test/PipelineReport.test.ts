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
} from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { Sql } from "./sqlite.ts";

it.effect("queries each resource report once across retries and reopening", () =>
  Effect.gen(function* () {
    const model = Resource.make("Inference", {
      demand: Schema.Struct({ estimate: Schema.Int }),
      consumption: Schema.Struct({ tokens: Schema.Int, cached: Schema.NullOr(Schema.Int) }),
    });

    const ocr = Resource.make("OCR", { consumption: Schema.Struct({ pages: Schema.Int }) });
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
          yield* ocr.consume({ pages: 3 });
          yield* model.consume({ tokens: 9, cached: null });
          return yield* Effect.fail("invalid answer");
        }

        yield* model.consume({ tokens: 7, cached: 0 });
        yield* model.consume({ tokens: 7, cached: 0 });
        return "ok";
      }),
    });

    const pipeline = Pipeline.make("Extracts", { inboxes: [documents], functions: [extract] });

    const run = Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Query.from(documents).select((d) => ({ text: extract.call(d) })));
      const pages = yield* service.evaluate(Query.from(ocr.consumption).select((c) => c.amount));
      expect(pages).toEqual([{ pages: 3 }]);
      return yield* service.evaluate(
        Query.from(model.consumption)
          .join(extract.physicalCalls, (c, p) => Query.eq(c.physicalCallId, p.physicalCallId))
          .unnest(({ right }) => ({ member: right.calls }))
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

    expect(initial.report.consumption).toHaveLength(4);
    const reopened = yield* run;
    expect(reopened.value).toEqual(initial.value);
    expect(reopened.report.consumption).toEqual([]);
    expect(calls).toBe(2);
    const inspection = yield* LocalPipelineEngine.inspect(pipeline);

    expect(inspection.consumption).toContainEqual({
      resource: "Inference",
      field: "cached",
      reports: 3,
      measured: 2,
      total: 0,
    });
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
        return snapshot.rows.length;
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
      consumption: [],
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
      consumption: [],
    });

    expect(events).toHaveLength(4);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
