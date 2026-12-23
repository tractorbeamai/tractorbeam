import { expect, it } from "@effect/vitest";
import { Fn, Inbox, Outbox, Query, View } from "@tractorbeam/pipelines";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import * as PipelineEngine from "../src/internal/pipelineEngine.ts";
import * as Pipeline from "../src/internal/registration/pipeline.ts";

it.prop(
  "query sources and procedures have separate namespaces",
  { id: Arbitrary.schema(Schema.String) },
  ({ id }) => {
    const schema = Schema.Struct({ value: Schema.Int });
    const inbox = Inbox.make(id, { schema });
    const query = Query.from(inbox).select((r) => r);
    const view = View.make(id, { query });
    const outbox = Outbox.make(id, { query });
    const fn = Fn.make(id, { input: schema, output: Schema.Int });
    const layer = fn.toLayer(({ value }) => Effect.succeed(value));
    const members = { inboxes: [inbox], functions: [layer], outboxes: [] };

    expect(() => Pipeline.make("Valid", members)).not.toThrow();

    expect(() =>
      Pipeline.make("Valid", { ...members, functions: [], outboxes: [outbox] }),
    ).not.toThrow();

    expect(() => Pipeline.make("Conflict", { ...members, functions: [fn, layer] })).toThrow(
      "Duplicate function or outbox name",
    );

    expect(() => Pipeline.make("Conflict", { ...members, outboxes: [outbox] })).toThrow(
      "Duplicate function or outbox name",
    );

    expect(() =>
      Pipeline.make("Conflict", { ...members, functions: [], outboxes: [outbox, outbox] }),
    ).toThrow("Duplicate function or outbox name");

    expect(() => Pipeline.make("Conflict", { ...members, inboxes: [inbox, inbox] })).toThrow(
      "Duplicate query source",
    );

    expect(() => Pipeline.make("Conflict", { ...members, views: [view] })).toThrow(
      "Duplicate query source",
    );

    expect(() =>
      Pipeline.make("Conflict", { ...members, inboxes: [], views: [view, view] }),
    ).toThrow("Duplicate query source");

    for (const table of [fn.logicalCalls, fn.physicalCalls, fn.dependencies]) {
      const shadow = Inbox.make(table.id, { schema });

      expect(() => Pipeline.make("Conflict", { ...members, inboxes: [shadow] })).toThrow(
        "Duplicate query source",
      );
    }
  },
);

it.effect.prop(
  "omitted lists register and validate like explicit empty ones",
  {
    inboxes: Arbitrary.schema(Schema.Boolean),
    functions: Arbitrary.schema(Schema.Boolean),
    views: Arbitrary.schema(Schema.Boolean),
    outboxes: Arbitrary.schema(Schema.Boolean),
  },
  (present) =>
    Effect.gen(function* () {
      const schema = Schema.Struct({ value: Schema.Int });
      const inbox = Inbox.make("Values", { schema });
      const query = Query.from(inbox).select((r) => r);

      const all = {
        inboxes: [inbox],
        functions: [Fn.make("Read", { input: schema, output: Schema.Int })],
        views: [View.make("Copy", { query })],
        outboxes: [Outbox.make("Send", { query })],
      };

      const explicit = {
        inboxes: present.inboxes ? all.inboxes : [],
        functions: present.functions ? all.functions : [],
        views: present.views ? all.views : [],
        outboxes: present.outboxes ? all.outboxes : [],
      };

      const omitted: Pipeline.Members = {
        ...(present.inboxes && { inboxes: all.inboxes }),
        ...(present.functions && { functions: all.functions }),
        ...(present.views && { views: all.views }),
        ...(present.outboxes && { outboxes: all.outboxes }),
      };

      const plans: Pipeline.LogicalPlan[] = [];

      const engine = PipelineEngine.makeUnsafe({
        register: (plan) => {
          plans.push(plan);
          return Effect.die("registered");
        },
      });

      const pipeline = Pipeline.make("Members", omitted);

      for (const { layer } of [pipeline, Pipeline.make("Members", explicit)]) {
        yield* Effect.void.pipe(
          Effect.provide(layer),
          Effect.provideService(PipelineEngine.PipelineEngine, engine),
          Effect.exit,
        );
      }

      expect(plans).toHaveLength(2);
      expect(plans[0]).toStrictEqual(plans[1]);

      expect(Struct.pick(pipeline, ["inboxes", "functions", "views", "outboxes"])).toStrictEqual(
        explicit,
      );

      expect(() => Pipeline.make("Conflict", { ...omitted, inboxes: [inbox, inbox] })).toThrow(
        "Duplicate query source",
      );
    }),
);

it.effect("an encoded engine exchanges domain rows without replaying source codecs", () => {
  const Counts = Inbox.make("Counts", {
    schema: Schema.Struct({ count: Schema.FiniteFromString, id: Schema.Int }),
    key: (row) => row.count.toFixed(),
  });

  const Stats = Pipeline.make("Stats", { inboxes: [Counts], functions: [], outboxes: [] });
  const query = Query.from(Counts).select((row) => row);
  const writes: unknown[] = [];
  const waits: string[] = [];

  const engine = PipelineEngine.makeUnsafe({
    register: (plan) =>
      Effect.succeed({
        send: (inbox, rows) =>
          Effect.sync(() => {
            writes.push([plan.name, inbox, rows]);
            const id = String(writes.length);

            const wait = Effect.sync(() => {
              waits.push(id);
            });

            return Object.assign(wait, { id });
          }),
        submit: () => Effect.succeed(Effect.succeed([{ count: 7, id: 1 }])),
        snapshot: () => Effect.succeed({ cursor: "first", rows: [{ count: "7", id: 1 }] }),
        subscribe: () => Stream.empty,
      } satisfies Pipeline.Encoded),
  });

  return Effect.gen(function* () {
    const stats = yield* Stats;

    const invalid = yield* stats.evaluate(Counts.insert([{ count: 7, id: 1.5 }])).pipe(Effect.flip);

    expect(invalid._tag).toBe("EngineError");
    yield* stats.evaluate(Counts.insert([{ count: 7, id: 1 }]));

    expect(writes).toEqual([
      ["Stats", "Counts", [{ key: expect.any(String), value: { count: 7, id: 1 } }]],
    ]);

    expect(waits).toEqual(["1"]);
    const rows = yield* stats.evaluate(query);
    expect(rows).toEqual([{ count: 7, id: 1 }]);
    const handle = yield* stats.evaluate(query, { wait: false });
    const later = yield* handle;
    expect(later).toEqual(rows);
    const mismatch = yield* stats.snapshot(View.make("Totals", { query })).pipe(Effect.flip);
    expect(mismatch._tag).toBe("SchemaError");
  }).pipe(
    Effect.provide(Stats.layer),
    Effect.provideService(PipelineEngine.PipelineEngine, engine),
  );
});
