import { expect, it } from "@effect/vitest";
import { Inbox, Pipeline, PipelineEngine, Query } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

it.effect("an encoded engine exchanges domain rows without replaying source codecs", () => {
  const Counts = Inbox.make("Counts", {
    schema: Schema.Struct({ count: Schema.FiniteFromString, id: Schema.Int }),
  });

  const Stats = Pipeline.make("Stats", { inboxes: [Counts], functions: [], outboxes: [] });
  const query = Query.from(Counts).select((row) => row);
  const writes: unknown[] = [];

  const engine = PipelineEngine.makeEncoded({
    register: (plan) =>
      Effect.succeed({
        append: (inbox, id, rows) =>
          Effect.sync(() => {
            writes.push([plan.name, inbox, id, rows]);
            return "first";
          }),
        collect: () => Effect.succeed([{ count: 7, id: 1 }]),
        snapshot: () => Effect.succeed({ frontier: "first", rows: [{ count: "7", id: 1 }] }),
        subscribe: () => Stream.empty,
      } satisfies Pipeline.Encoded),
  });

  return Effect.gen(function* () {
    const stats = yield* Stats;
    const invalid = yield* stats.append(Counts, "a", [{ count: 7, id: 1.5 }]).pipe(Effect.flip);
    expect(invalid._tag).toBe("EngineError");
    yield* stats.append(Counts, "a", [{ count: 7, id: 1 }]);
    expect(writes).toEqual([["Stats", "Counts", "a", [{ count: 7, id: 1 }]]]);
    const rows = yield* stats.collect(query);
    expect(rows).toEqual([{ count: 7, id: 1 }]);
    const mismatch = yield* stats.snapshot(query).pipe(Effect.flip);
    expect(mismatch._tag).toBe("SchemaError");
  }).pipe(
    Effect.provide(Stats.layer),
    Effect.provideService(PipelineEngine.PipelineEngine, engine),
  );
});
