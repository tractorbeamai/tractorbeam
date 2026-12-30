import { expect, it } from "@effect/vitest";
import { Fn, Inbox, Outbox, Pipeline, Query, View } from "@tractorbeam/pipelines";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as PipelineEngine from "../src/internal/engine.ts";

it.each([{ maxAttempts: 0 }, { maxAttempts: 1.5 }, { maxAttempts: 2, multiplier: 0 }])(
  "rejects the retry policy %o when declaring a function",
  (retry) => {
    expect(() =>
      Fn.make("Read", {
        input: Schema.Int,
        output: Schema.Int,
        run: Effect.succeed,
        retry,
      }),
    ).toThrow(RangeError);
  },
);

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
    const members = { inboxes: [inbox], functions: [layer] };

    expect(() => Pipeline.make("Valid", members)).not.toThrow();

    expect(() => Pipeline.make("Valid", { inboxes: [inbox], outboxes: [outbox] })).not.toThrow();

    expect(() => Pipeline.make("Conflict", { ...members, functions: [fn, layer] })).toThrow(
      "Duplicate function or outbox name",
    );

    expect(() => Pipeline.make("Conflict", { ...members, outboxes: [outbox] })).toThrow(
      "Duplicate function or outbox name",
    );

    expect(() => Pipeline.make("Conflict", { outboxes: [outbox, outbox] })).toThrow(
      "Duplicate function or outbox name",
    );

    expect(() => Pipeline.make("Conflict", { ...members, inboxes: [inbox, inbox] })).toThrow(
      "Duplicate query source",
    );

    expect(() => Pipeline.make("Conflict", { ...members, views: [view] })).toThrow(
      "Duplicate query source",
    );

    expect(() => Pipeline.make("Conflict", { views: [view, view] })).toThrow(
      "Duplicate query source",
    );

    for (const table of [fn.logicalCalls, fn.physicalCalls, fn.dependencies]) {
      const shadow = Inbox.make(table.id, { schema });

      expect(() => Pipeline.make("Conflict", { ...members, inboxes: [shadow] })).toThrow(
        "Duplicate query source",
      );
    }
  },
);

it.effect("an encoded engine exchanges domain rows without replaying source codecs", () => {
  const Counts = Inbox.make("Counts", {
    schema: Schema.Struct({ count: Schema.FiniteFromString, id: Schema.Int }),
    key: (row) => row.count.toFixed(),
  });

  const query = Query.from(Counts).select((row) => row);
  const totals = View.make("Totals", { query });
  const Stats = Pipeline.make("Stats", { inboxes: [Counts], views: [totals] });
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
        snapshot: () => Effect.succeed([{ count: "7", id: 1 }]),
        subscribe: () => Stream.empty,
      }),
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
    const mismatch = yield* stats.snapshot(totals).pipe(Effect.flip);
    expect(mismatch._tag).toBe("SchemaError");
  }).pipe(
    Effect.provide(Stats.layer),
    Effect.provideService(PipelineEngine.PipelineEngine, engine),
  );
});
