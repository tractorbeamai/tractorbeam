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
  eq,
  or,
} from "@tractorbeam/pipelines";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { plan as logicalPlan } from "../src/internal/registration/pipeline.ts";
import * as PipelinePlan from "../src/internal/registration/plan.ts";
import { layer as storageLayer, Storage } from "../src/internal/storage/storage.ts";

it.effect("inspection, planning and registration reject incompatible tables before writing", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE "tb_commit" (id INTEGER NOT NULL)`;
    const before = yield* sql`SELECT * FROM sqlite_master`;
    const library = Pipeline.make("Library", {});

    const failure = {
      reason: {
        _tag: "Unavailable",
        cause: { cause: "Incompatible SQLite schema for tb_commit; use a fresh database" },
      },
    };

    const inspection = yield* Effect.flip(LocalPipelineEngine.inspect(library));
    const preview = yield* Effect.flip(LocalPipelineEngine.plan(library));
    const opening = library.pipe(Effect.provide(LocalPipelineEngine.layerSql(library)));
    const registration = yield* Effect.flip(opening);
    const after = yield* sql`SELECT * FROM sqlite_master`;
    expect(inspection).toMatchObject(failure);
    expect(preview).toMatchObject(failure);
    expect(registration).toMatchObject(failure);
    expect(after).toEqual(before);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "plans distinct inputs without registering views, reserving capacity or starting calls",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const schema = Schema.Struct({ text: Schema.String, estimate: Schema.Int });
      const pages = Inbox.make("Pages", { schema });
      const model = Resource.make("Model", { request: Schema.Struct({ tokens: Schema.Int }) });
      const calls: string[] = [];

      const extract = Fn.make("Extract", {
        input: schema,
        output: Schema.String,
        resources: (doc) => [
          model.request({
            tokens: Query.caseWhen(Query.gt(doc.estimate, 10), Query.add(doc.estimate, 3)).else(9),
          }),
        ],
        run: Effect.fnUntraced(function* ({ text }) {
          calls.push(text);
          yield* model.recordUsage({ tokens: text.length });
          return text;
        }),
      });

      const lookup = Query.makeParametric({ name: Schema.String }, ({ name }) =>
        Query.from(pages)
          .where((p) => eq(p.text, name))
          .select((p) => ({ answer: extract.call(p) })),
      );

      const library = Pipeline.make("Library", {
        inboxes: [pages],
        functions: [extract],
        resources: [model],
      });

      const Live = LocalPipelineEngine.layerSql(library).pipe(Layer.provide(model.layer()));
      const row = { text: "solar", estimate: 12 };

      yield* Effect.gen(function* () {
        const service = yield* library;

        yield* service.evaluate(pages.insert([row, row, { text: "other", estimate: 9 }]));
      }).pipe(Effect.provide(Live));

      const query = lookup({ name: row.text });

      const catalog = View.make("Catalog", {
        query: Query.from(pages).select((p) => ({ result: extract.call(p) })),
      });

      const edited = Pipeline.make("Library", {
        inboxes: [pages],
        functions: [extract],
        resources: [model],
        views: [catalog],
      });

      yield* sql`PRAGMA query_only = ON`;
      const continuous = yield* LocalPipelineEngine.plan(library);
      expect(continuous.functions).toEqual([]);
      const plan = yield* LocalPipelineEngine.plan(library, query);
      expect(plan.functions).toMatchObject([{ name: "Extract", required: 1, answered: 0 }]);

      expect(plan.resources).toEqual([
        { name: "Model", functionId: "Extract", inputs: 1, request: { tokens: 15 } },
      ]);

      const changed = yield* LocalPipelineEngine.plan(edited);
      expect(changed.resources).toMatchObject([{ inputs: 2, request: { tokens: 24 } }]);
      const history = yield* LocalPipelineEngine.inspect(library);

      expect(history.functions).toMatchObject([
        { logicalCalls: 0, physicalCalls: 0, attempts: 0, retries: 0 },
      ]);

      expect(calls).toEqual([]);
      yield* sql`PRAGMA query_only = OFF`;

      const { value, report } = yield* Effect.gen(function* () {
        const service = yield* library;
        return yield* service.evaluate(query);
      }).pipe(Effect.provide(Live), Pipeline.withReport);

      expect(value).toEqual([{ answer: "solar" }, { answer: "solar" }]);
      expect(calls).toEqual(["solar"]);
      expect(report.usage).toMatchObject([{ resource: "Model", amount: { tokens: 5 } }]);
      const remaining = yield* LocalPipelineEngine.plan(edited);

      expect(remaining.resources).toMatchObject([{ inputs: 1, request: { tokens: 9 } }]);
      yield* sql`PRAGMA query_only = ON`;
      const stored = yield* LocalPipelineEngine.inspect(library);

      expect(stored.functions).toMatchObject([
        { logicalCalls: 1, physicalCalls: 1, attempts: 1, retries: 0 },
      ]);

      expect(stored.usage).toEqual([
        { resource: "Model", field: "tokens", records: 1, measured: 1, total: 5 },
      ]);

      expect(calls).toEqual(["solar"]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

// Only numbers count, so neither a group nor a string in `extra` may add to a total.
const request = Schema.Struct({
  group: Schema.String,
  tokens: Schema.Finite,
  extra: Schema.Union([Schema.Finite, Schema.String, Schema.Null]),
});

const Texts = Inbox.make("Texts", {
  schema: Schema.Struct({
    ...request.fields,
    reader: Schema.String,
  }),
});

it.effect.prop(
  "estimates the inputs that execution picks when different inputs share a key",
  {
    rows: Arbitrary.array(
      Arbitrary.schema(
        Schema.Struct({
          group: Schema.Literals(["1", "2", "3", "4", "5", "6", "7", "8", "9"]),
          reader: Schema.Literals(["first", "second", "query"]),
          tokens: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
          extra: Schema.NullOr(Schema.Literals([0, 5, -2, "7", "1e3", "none"])),
        }),
      ),
      { minLength: 6, maxLength: 30 },
    ),
    evaluated: Arbitrary.schema(Schema.Boolean),
  },
  Effect.fnUntraced(
    function* ({ rows, evaluated }) {
      const model = Resource.make("Model", { request });
      const slots = Resource.make("Slots");

      const score = Fn.make("Score", {
        input: Texts.schema,
        output: Schema.Finite,
        key: ["group"],
        resources: [model, slots],
        run: ({ tokens }) => Effect.succeed(tokens),
      });

      const readBy = (reader: string) => Query.from(Texts).where((row) => eq(row.reader, reader));

      const viewOf = <N extends string>(reader: N) =>
        View.make(reader, {
          query: readBy(reader).select((row) => ({ score: score.call(row) })),
        });

      const first = viewOf("first");
      const second = viewOf("second");
      const members = { inboxes: [Texts], functions: [score], resources: [model, slots] };
      const before = Pipeline.make("Scores", members);
      const after = Pipeline.make("Scores", { ...members, views: [first, second] });

      const Policies = Layer.merge(model.layer(), slots.layer());

      const recorded = Query.from(score.logicalCalls).select(({ memoKey, input }) => ({
        key: memoKey,
        tokens: input.tokens,
        extra: input.extra,
      }));

      // A plan must leave out the calls on record, even those with another input.
      const known = yield* Effect.gen(function* () {
        const service = yield* before;
        yield* service.evaluate(Texts.insert(rows));

        yield* service.evaluate(
          Query.from(Texts)
            .where((row) => or(eq(row.group, "1"), eq(row.group, "2")))
            .select((row) => ({ score: score.call(row) })),
        );

        const found = yield* service.evaluate(recorded);
        return new Set(found.map(({ key }) => key));
      }).pipe(Effect.provide(Layer.provide(LocalPipelineEngine.layerSql(before), Policies)));

      // Reads the views in another order than the pipeline declares them.
      const query = readBy("query")
        .leftJoin(second, (row, view) => eq(row.tokens, view.score))
        .leftJoin(first, ({ left }, view) => eq(left.tokens, view.score))
        .select(({ left }) => ({ score: score.call(left.left) }));

      const plan = yield* LocalPipelineEngine.plan(after, evaluated ? query : undefined);

      const calls = yield* Effect.gen(function* () {
        const service = yield* after;

        if (evaluated) {
          yield* service.evaluate(query);
        } else {
          const unread = { group: "10", reader: "nobody", tokens: 1, extra: 1 };
          yield* service.evaluate(Texts.insert([unread]));
        }

        return yield* service.evaluate(recorded);
      }).pipe(Effect.provide(Layer.provide(LocalPipelineEngine.layerSql(after), Policies)));

      const created = calls.filter(({ key }) => !known.has(key));
      const extras = created.map(({ extra }) => extra).filter(Predicate.isNumber);
      const total = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0);
      expect(plan.functions).toMatchObject([{ required: created.length }]);

      expect(plan.resources).toEqual(
        created.length
          ? [
              {
                name: "Model",
                functionId: "Score",
                inputs: created.length,
                request: {
                  tokens: total(created.map(({ tokens }) => tokens)),
                  ...(extras.length && { extra: total(extras) }),
                },
              },
              { name: "Slots", functionId: "Score", inputs: created.length, request: {} },
            ]
          : [],
      );

      const settled = yield* LocalPipelineEngine.plan(after, evaluated ? query : undefined);
      expect(settled.functions).toMatchObject([{ required: 0 }]);
      expect(settled.resources).toEqual([]);
    },
    (effect) => Effect.provide(effect, SqliteClient.layer({ filename: ":memory:" })),
  ),
  // Opening the engine takes most of the time, so check many keys in a few cases.
  { arbitrary: { runs: 8 }, timeout: 15_000 },
);

it.effect("a resource total that overflows fails the plan, as sum fails a query", () =>
  Effect.gen(function* () {
    const model = Resource.make("Model", { request });

    const score = Fn.make("Score", {
      input: Texts.schema,
      output: Schema.Finite,
      resources: [model],
      run: ({ tokens }) => Effect.succeed(tokens),
    });

    const pipeline = Pipeline.make("Scores", {
      inboxes: [Texts],
      functions: [score],
      resources: [model],
    });

    const Live = Layer.provide(LocalPipelineEngine.layerSql(pipeline), model.layer());

    const rows = ["first", "second"].map((reader) => ({
      reader,
      group: "1",
      tokens: Number.MAX_VALUE,
      extra: null,
    }));

    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Texts.insert(rows));
    }).pipe(Effect.provide(Live));

    const query = Query.from(Texts).select((row) => ({ score: score.call(row) }));
    const failed = yield* Effect.flip(LocalPipelineEngine.plan(pipeline, query));

    expect(failed).toMatchObject({
      _tag: "EngineError",
      reason: { _tag: "Invalid", cause: { message: "sum must produce a finite number" } },
    });
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

// Memo keys include the function, so reading every function's answers would give the same
// results. It would also make each query slower as unrelated history grows.
it.effect("a function's lookup reads only its own answers", () =>
  Effect.gen(function* () {
    const words = Inbox.make("Words", { schema: Schema.Struct({ text: Schema.String }) });
    const fields = { input: Schema.String, output: Schema.Int };
    const size = Fn.make("Size", { ...fields, run: (text) => Effect.succeed(text.length) });
    const twice = Fn.make("Twice", { ...fields, run: (text) => Effect.succeed(text.length * 2) });
    const pipeline = Pipeline.make("Words", { inboxes: [words], functions: [size, twice] });

    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(words.insert([{ text: "hello" }]));

      yield* service.evaluate(
        Query.from(words).select((r) => ({ size: size.call(r.text), twice: twice.call(r.text) })),
      );
    }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline)));

    const planned = yield* Effect.fromResult(PipelinePlan.make(logicalPlan(pipeline.id, pipeline)));

    const answers = yield* Effect.gen(function* () {
      const storage = yield* Storage;
      yield* storage.openPipeline(pipeline.id, planned.tables, planned.resourceHistory);
      return yield* storage.listRows(planned.histories.get(size.id)!.answers);
    }).pipe(Effect.provide(storageLayer));

    expect(answers).toMatchObject([{ succeeded: true, value: 5 }]);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
