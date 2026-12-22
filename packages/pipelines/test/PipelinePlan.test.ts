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
} from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

it.effect(
  "plans distinct inputs without registering views, reserving capacity or starting calls",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const schema = Schema.Struct({ text: Schema.String, estimate: Schema.Int });
      const pages = Inbox.make("Pages", { schema });
      const model = Resource.make("Model", { demand: Schema.Struct({ tokens: Schema.Int }) });
      const calls: string[] = [];

      const extract = Fn.make("Extract", {
        input: schema,
        output: Schema.String,
        resources: [model.require({ tokens: "estimate" })],
        run: Effect.fnUntraced(function* ({ text }) {
          calls.push(text);
          yield* model.consume({ tokens: text.length });
          return text;
        }),
      });

      const lookup = Query.parameterized({ name: Schema.String }, ({ name }) =>
        Query.from(pages)
          .where((p) => eq(p.text, name))
          .select((p) => ({ answer: extract.call(p) })),
      );

      const library = Pipeline.make("Library", {
        inboxes: [pages],
        functions: [extract],
        queries: { lookup },
      });

      const Live = LocalPipelineEngine.layerSql(library).pipe(Layer.provide(model.layer()));
      const row = { text: "solar", estimate: 12 };

      yield* Effect.gen(function* () {
        const service = yield* library;

        yield* service.evaluate(pages.insert([row, row, { text: "other", estimate: 9 }]), {
          id: "one",
        });
      }).pipe(Effect.provide(Live));

      const query = library.queries.lookup({ name: row.text });

      const catalog = View.make("Catalog", {
        query: Query.from(pages).select((p) => ({ result: extract.call(p) })),
      });

      const edited = Pipeline.make("Library", {
        inboxes: [pages],
        functions: [extract],
        views: [catalog],
      });

      yield* sql`PRAGMA query_only = ON`;
      const continuous = yield* LocalPipelineEngine.plan(library);
      expect(continuous.functions).toEqual([]);
      const plan = yield* LocalPipelineEngine.plan(library, query);
      expect(plan.functions).toMatchObject([{ name: "Extract", required: 1, answered: 0 }]);

      expect(plan.resources).toEqual([
        { name: "Model", functionId: "Extract", inputs: 1, demand: { tokens: 12 } },
      ]);

      const changed = yield* LocalPipelineEngine.plan(edited);
      expect(changed.changes).toMatchObject([{ name: "Catalog" }]);
      expect(changed.resources).toMatchObject([{ inputs: 2, demand: { tokens: 21 } }]);
      const history = yield* LocalPipelineEngine.inspect(library);
      expect(history.functions).toMatchObject([{ calls: 0 }]);
      expect(calls).toEqual([]);
      yield* sql`PRAGMA query_only = OFF`;

      const { value, report } = yield* Effect.gen(function* () {
        const service = yield* library;
        return yield* service.evaluate(query);
      }).pipe(Effect.provide(Live), Pipeline.withReport);

      expect(value).toEqual([{ answer: "solar" }, { answer: "solar" }]);
      expect(calls).toEqual(["solar"]);
      expect(report.consumption).toMatchObject([{ resource: "Model", amount: { tokens: 5 } }]);
      const remaining = yield* LocalPipelineEngine.plan(edited);

      expect(remaining.resources).toMatchObject([{ inputs: 1, demand: { tokens: 9 } }]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
