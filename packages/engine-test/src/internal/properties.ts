import { expect, it } from "@effect/vitest";
import { Fn, Inbox, Outbox, Pipeline, Query, View } from "@tractorbeam/pipelines";
import type * as PipelineEngine from "@tractorbeam/pipelines/PipelineEngine";
import type * as Worker from "@tractorbeam/pipelines/Worker";
import * as Arbitrary from "effect/Arbitrary";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { delivered } from "./delivered.ts";
import { multiset } from "./rows.ts";

export type Implemented = Extract<Parameters<typeof Worker.run>[0], { functions: unknown }>;

/**
 * Builds a backend's engine for any pipeline, as `LocalPipelineEngine.layerMemory` does. `R` is
 * the durable storage the engine needs, which outlives an engine restart.
 */
export type Engine<R = never, E = PipelineEngine.EngineError> = <P extends Implemented, Id>(
  pipeline: P & {
    layer: Layer.Layer<Id, PipelineEngine.EngineError, PipelineEngine.PipelineEngine>;
  },
) => Layer.Layer<Id, E, R | Worker.LocalRequirements<P>>;

const flags = Arbitrary.array(Arbitrary.schema(Schema.Boolean), { maxLength: 12 });

const leaf = Schema.Literals(["call", "null", "present", "large"]);
type Condition =
  | typeof leaf.Type
  | { readonly all: boolean; readonly left: Condition; readonly right: Condition };

function condition(depth: number): Schema.Codec<Condition> {
  if (depth === 0) {
    return leaf;
  }

  const child = condition(depth - 1);
  return Schema.Union([leaf, Schema.Struct({ all: Schema.Boolean, left: child, right: child })]);
}

export function properties<E>(name: string, engine: Engine<never, E>) {
  it.effect.prop(
    `${name}: and/or keep a row whenever their arguments prove it, in any order`,
    {
      rows: Arbitrary.array(
        Arbitrary.all({
          n: Schema.Literals([0, 1, 2]).pipe(Schema.NullOr, Arbitrary.schema),
          answer: Schema.Boolean.pipe(Schema.UndefinedOr, Arbitrary.schema),
        }),
        { minLength: 1, maxLength: 6 },
      ),
      test: condition(3),
    },
    ({ rows, test }) => {
      const Rows = Inbox.make("Rows", {
        schema: Schema.Struct({ id: Schema.Int, n: Schema.NullOr(Schema.Int) }),
      });

      const Check = Fn.make("Check", {
        input: Schema.Int,
        output: Schema.Boolean,
        error: Schema.String,
        run: (id) => {
          const answer = rows[id]!.answer;
          return answer === undefined ? Effect.fail("no") : Effect.succeed(answer);
        },
      });

      const pipeline = Pipeline.make("Logic", {
        inboxes: [Rows],
        functions: [Check],
        outboxes: [],
      });

      const query = Query.from(Rows)
        .where((r) => {
          const build = (node: Condition): Query.Expression<boolean, "Rows"> => {
            switch (node) {
              case "call":
                return Check.call(r.id);
              case "null":
                return Query.isNull(r.n);
              case "present":
                return Query.isNotNull(r.n);
              case "large":
                return Query.gt(r.id, 1);
              default:
                return (node.all ? Query.and : Query.or)(build(node.left), build(node.right));
            }
          };

          return build(test);
        })
        .select((r) => ({ id: r.id }));

      // A failed call has no answer. A false conjunct or a true disjunct
      // still decides the result, regardless of which side failed.
      const holds = (node: Condition, id: number): boolean | undefined => {
        switch (node) {
          case "call":
            return rows[id]!.answer;
          case "null":
            return rows[id]!.n === null;
          case "present":
            return rows[id]!.n !== null;
          case "large":
            return id > 1;
          default: {
            const sides = [holds(node.left, id), holds(node.right, id)];

            if (sides.includes(!node.all)) {
              return !node.all;
            }

            return sides.includes(undefined) ? undefined : node.all;
          }
        }
      };

      return Effect.gen(function* () {
        const service = yield* pipeline;
        const facts = rows.map(({ n }, id) => ({ id, n }));
        yield* service.evaluate(Rows.insert(facts), { id: "1" });

        const expected = facts
          .filter(({ id }) => holds(test, id) === true)
          .map(({ id }) => ({ id }));

        const actual = yield* service.evaluate(query);
        expect(multiset(actual)).toEqual(multiset(expected));
      }).pipe(Effect.provide(engine(pipeline)));
    },
    { arbitrary: { runs: 100 }, timeout: 15_000 },
  );

  it.effect.prop(
    `${name}: latestBy picks the greatest order and rejects ties or mixed types in either arrival order`,
    {
      orders: Arbitrary.array(Arbitrary.schema(Schema.Literals([0, 1, 2, 0n, 1n, 2n])), {
        minLength: 1,
        maxLength: 4,
      }),
    },
    ({ orders }) =>
      Effect.gen(function* () {
        const Versions = Inbox.make("Versions", {
          schema: Schema.Struct({
            id: Schema.Int,
            key: Schema.Int,
            at: Schema.Union([Schema.Int, Schema.BigInt]),
          }),
        });

        const pipeline = Pipeline.make("Latest", {
          inboxes: [Versions],
          functions: [],
          outboxes: [],
        });

        const query = Query.from(Versions)
          .latestBy(
            (r) => r.key,
            (r) => r.at,
          )
          .select((r) => ({ id: r.id }));

        const rows = orders.map((at, id) => ({ id, key: 0, at }));
        const mixed = orders.some((at) => typeof at !== typeof orders[0]);
        const tied = new Set(orders).size !== orders.length;

        for (const arrived of [rows, rows.toReversed()]) {
          yield* Effect.gen(function* () {
            const service = yield* pipeline;
            yield* service.evaluate(Versions.insert(arrived), { id: "1" });

            if (mixed || tied) {
              yield* Effect.flip(service.evaluate(query));
            } else {
              const latest = rows.reduce((a, b) => (a.at > b.at ? a : b));
              const actual = yield* service.evaluate(query);
              expect(actual).toEqual([{ id: latest.id }]);
            }
          }).pipe(Effect.provide(engine(pipeline)));
        }
      }),
    { arbitrary: { runs: 100 } },
  );

  it.effect.prop(
    `${name}: distinct windows count each non-null value once per partition prefix`,
    {
      items: Arbitrary.array(
        Arbitrary.all({
          group: Arbitrary.schema(Schema.Boolean),
          value: Arbitrary.schema(Schema.Literals([-1, 0, 2]).pipe(Schema.NullOr)),
        }),
        { maxLength: 12 },
      ),
    },
    ({ items }) => {
      const events = Inbox.make("Events", {
        schema: Schema.Struct({
          at: Schema.Int,
          group: Schema.Boolean,
          value: Schema.NullOr(Schema.Int),
        }),
      });

      const pipeline = Pipeline.make("DistinctWindow", {
        inboxes: [events],
        functions: [],
        outboxes: [],
      });

      const running = Query.from(events).select((r) => ({
        at: r.at,
        prefix: Query.arrayAgg(Query.distinct(r.value)).over({
          partitionBy: r.group,
          orderBy: r.at,
        }),
        count: Query.count(Query.distinct(r.value)).over({ partitionBy: r.group, orderBy: r.at }),
        total: Query.sum(Query.distinct(r.value)).over({ partitionBy: r.group, orderBy: r.at }),
      }));

      const rows = items.map((item, at) => ({ ...item, at }));

      const expected = rows.map(({ at, group }) => {
        const prefix = new Set(
          rows
            .slice(0, at + 1)
            .filter((r) => r.group === group)
            .map((r) => r.value),
        );

        const values = [...prefix].filter((value) => value !== null);

        return {
          at,
          prefix: [...prefix],
          count: values.length,
          total: values.length ? values.reduce<number>((a, b) => a + b, 0) : null,
        };
      });

      return Effect.gen(function* () {
        const service = yield* pipeline;
        yield* service.evaluate(events.insert(rows.toReversed()), { id: "one" });
        const result = yield* service.evaluate(running);
        expect(multiset(result)).toEqual(multiset(expected));
      }).pipe(Effect.provide(engine(pipeline)));
    },
  );

  // Storage writes JSON, which has no undefined. Reading a row back must never look like a change.
  it.effect.prop(
    `${name}: missing and null fields settle after one delivery and one call`,
    {
      kind: Arbitrary.schema(Schema.Literals(["optional", "optionalKey", "nullish"])),
      nullable: Arbitrary.schema(Schema.Boolean),
      shape: Arbitrary.schema(Schema.Literals(["select", "extend", "groupBy", "leftJoin"])),
      values: Arbitrary.array(
        Arbitrary.schema(Schema.Literals(["absent", "undefined", "null", "number"])),
        { minLength: 1, maxLength: 4 },
      ),
    },
    ({ kind, nullable, shape, values }) => {
      const value = nullable ? Schema.NullOr(Schema.Finite) : Schema.Finite;

      const field = {
        optional: Schema.optional(value),
        optionalKey: Schema.optionalKey(value),
        nullish: Schema.NullishOr(value),
      }[kind] as Schema.Schema<number | null | undefined>;

      const events = Inbox.make("Events", {
        schema: Schema.Struct({ id: Schema.Int, data: Schema.Struct({ field }) }),
      });

      type Event = typeof events.schema.Type;

      const cells = {
        absent: {},
        undefined: { field: undefined },
        null: { field: null },
        number: { field: 1 },
      };

      const rows = values
        .map((cell, id) => ({ id, data: cells[cell] }) as Event)
        .filter(Schema.is(events.schema));

      const fields = Query.from(events).select((r) => ({ id: r.id, field: r.data.field }));
      const source = Query.from(fields);

      const query = {
        select: () => source.select((r) => ({ id: r.id, out: r.field })),
        extend: () =>
          source.extend((r) => ({ out: r.field })).select((r) => ({ id: r.id, out: r.out })),
        groupBy: () => source.groupBy((r) => ({ id: r.id, out: r.field })).aggregate(() => ({})),
        leftJoin: () =>
          source
            .leftJoin(fields, (l, r) => Query.eq(l.id, r.id))
            .select((r) => ({ id: r.left.id, out: r.right.field })),
      }[shape]();

      const calls: number[] = [];

      const visit = Fn.make("Visit", {
        input: events.schema,
        output: Schema.NullishOr(Schema.Finite),
        run: (event) =>
          Effect.sync(() => {
            calls.push(event.id);
            return event.data.field;
          }),
      });

      const Visits = View.make("Visits", {
        query: Query.from(events).select((r) => ({ id: r.id, visited: visit.call(r) })),
      });

      const Rows = View.make("Rows", { query });
      let deliveries = 0;

      const Out = Outbox.make("Out", {
        query,
        // A change on every commit would deliver forever.
        to: () => Effect.suspend(() => (++deliveries > 5 ? Effect.never : Effect.void)),
      });

      const pipeline = Pipeline.make("Missing", {
        inboxes: [events],
        functions: [visit],
        views: [Rows, Visits],
        outboxes: [Out],
      });

      return Effect.gen(function* () {
        const service = yield* pipeline;
        yield* service.evaluate(events.insert(rows), { id: "one" });
        yield* service.evaluate(events.insert([]), { id: "two" });
        yield* delivered(service, Out);
        const snapshot = yield* service.snapshot(Rows);

        expect(multiset(snapshot.rows.map((r) => ({ id: r.id, out: r.out ?? null })))).toEqual(
          multiset(rows.map((r) => ({ id: r.id, out: r.data.field ?? null }))),
        );

        expect(deliveries).toBe(rows.length ? 1 : 0);
        expect(calls.toSorted()).toEqual(rows.map((r) => r.id));
      }).pipe(Effect.provide(engine(pipeline)));
    },
  );

  it.effect.prop(
    `${name}: nested calls share children and replay in input order without consuming retries`,
    {
      pages: Arbitrary.array(Arbitrary.schema(Schema.Literals(["a", "b", "?", "!"])), {
        maxLength: 8,
      }),
    },
    ({ pages }) => {
      const source = Inbox.make("Documents", {
        schema: Schema.Struct({ pages: Schema.Array(Schema.String) }),
      });

      const seen: string[] = [];

      const read = Fn.make("Read", {
        input: Schema.Struct({ page: Schema.String, index: Schema.Int }),
        key: ["page"],
        output: Schema.String,
        error: Schema.String,
        run: ({ page }) => {
          seen.push(page);
          return page === "!" ? Effect.fail("bad") : Effect.succeed(page.toUpperCase());
        },
      });

      const extract = Fn.make("Extract", {
        input: source.schema.fields.pages,
        output: Schema.String,
        run: Effect.fn("Extract")(function* (items: readonly string[]) {
          const lines = yield* Fn.all(
            items.map((page, index) =>
              read({ page, index }).pipe(Effect.catch((e) => Effect.succeed(e))),
            ),
          );

          if (lines.includes("?")) {
            return yield* read({ page: "review", index: items.length }).pipe(Effect.orDie);
          }

          return lines.join("|");
        }),
      });

      const results = View.make("Results", {
        query: Query.from(source).select((r) => ({ text: extract.call(r.pages) })),
      });

      const pipeline = Pipeline.make("Documents", {
        inboxes: [source],
        functions: [read, extract],
        views: [results],
        outboxes: [],
      });

      return Effect.gen(function* () {
        const service = yield* pipeline;
        const inputs = [pages, [...pages, "a"]];

        yield* service.evaluate(source.insert(inputs.map((items) => ({ pages: items }))), {
          id: "one",
        });

        const snapshot = yield* service.snapshot(results);

        expect(multiset(snapshot.rows)).toEqual(
          multiset(
            inputs.map((items) => ({
              text: items.includes("?")
                ? "REVIEW"
                : items.map((p) => (p === "!" ? "bad" : p.toUpperCase())).join("|"),
            })),
          ),
        );

        const unique = new Set([...pages, "a"]);

        if (pages.includes("?")) {
          unique.add("review");
        }

        expect(seen.sort()).toEqual([...unique].sort());

        const attempts = yield* service.evaluate(
          Query.from(extract.physicalCalls)
            .unnest((p) => ({ call: p.calls }))
            .select((r) => ({
              attempt: r.call.attempt,
              id: r.physicalCallId,
            })),
        );

        expect(attempts.every((a) => a.attempt === 1)).toBe(true);

        const edges = yield* service.evaluate(
          Query.from(extract.dependencies).select((r) => ({
            child: r.childLogicalCallId,
            id: r.physicalCallId,
          })),
        );

        expect(new Set(edges.map((e) => e.child)).size).toBe(unique.size);
        expect(edges.every((e) => attempts.some((a) => a.id === e.id))).toBe(true);
      }).pipe(Effect.provide(engine(pipeline)));
    },
    { timeout: 20_000 },
  );

  it.effect.prop(
    `${name}: an evaluation follows downstream work but excludes a later blocked call`,
    {
      copies: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
    },
    ({ copies }) =>
      Effect.gen(function* () {
        const source = Inbox.make("Source", { schema: Schema.Struct({ value: Schema.Int }) });
        const later = yield* Deferred.make<void>();
        const doubling = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();

        const classify = Fn.make("Classify", {
          input: Schema.Int,
          output: Schema.Int,
          run: (value) =>
            value === 1 ? Effect.succeed(value) : Effect.as(Deferred.await(later), value),
        });

        const double = Fn.make("Double", {
          input: Schema.Int,
          output: Schema.Int,
          run: (n) =>
            Effect.gen(function* () {
              if (n === 1) {
                yield* Deferred.succeed(doubling, undefined);
                yield* Deferred.await(release);
              }

              return n * 2;
            }),
        });

        const Doubled = View.make("Doubled", {
          query: Query.from(source).select((row) => ({
            value: double.call(classify.call(row.value)),
          })),
        });

        const pipeline = Pipeline.make("Progress", {
          inboxes: [source],
          functions: [classify, double],
          views: [Doubled],
          outboxes: [],
        });

        yield* Effect.gen(function* () {
          const service = yield* pipeline;

          const first = yield* service.evaluate(
            source.insert(Array.from({ length: copies }, () => ({ value: 1 }))),
            { id: "one", wait: false },
          );

          // A single slot can finish the first input before it starts the later call.
          yield* Deferred.await(doubling);

          const next = yield* service.evaluate(source.insert([{ value: 2 }]), {
            id: "two",
            wait: false,
          });

          yield* Deferred.succeed(release, undefined);
          yield* first;
          yield* service.evaluate(source.insert([]), { id: "one" });
          const earlier = yield* service.snapshot(Doubled);
          expect(earlier.rows).toEqual(Array(copies).fill({ value: 2 }));
          yield* Deferred.succeed(later, undefined);
          yield* next;
          const all = yield* service.snapshot(Doubled);

          expect(multiset(all.rows)).toEqual(
            multiset([...Array(copies).fill({ value: 2 }), { value: 4 }]),
          );
        }).pipe(Effect.provide(engine(pipeline)));
      }),
  );

  for (const outcome of ["answers", "fails"] as const) {
    it.effect(
      `${name}: an insert waits for a later insert's call that ${outcome} in the reply it needs`,
      () =>
        Effect.gen(function* () {
          const source = Inbox.make("Source", { schema: Schema.Struct({ value: Schema.Int }) });
          const requested = yield* Deferred.make<void>();
          const moved = yield* Deferred.make<void>();
          const blocked = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();

          const batches: string[] = [];

          const next = Fn.make("Next", {
            input: Schema.Int,
            output: Schema.Int,
            error: Schema.String,
            retry: { maxAttempts: 2 },
            batch: { maxSize: 2, maxWait: 0 },
            run: (values) =>
              Effect.gen(function* () {
                const batch = values.join();
                const again = batches.some((earlier) => earlier.includes("3"));
                batches.push(batch);

                if (batch === "1") {
                  yield* Deferred.await(requested);
                } else if (batch === "2,3") {
                  yield* Deferred.await(moved);
                } else if (again) {
                  yield* Deferred.succeed(blocked, undefined);
                  yield* Deferred.await(release);
                }

                return values.map((value) =>
                  outcome === "fails" && value === 3 && !again
                    ? Result.fail("busy")
                    : Result.succeed(value + 1),
                );
              }),
          });

          const Values = View.make("Values", {
            query: Query.from(source).select((r) => ({
              value: next.call(next.call(next.call(r.value))),
            })),
          });

          const pipeline = Pipeline.make("SharedBatch", {
            inboxes: [source],
            functions: [next],
            views: [Values],
            outboxes: [],
          });

          yield* Effect.gen(function* () {
            const service = yield* pipeline;

            const first = yield* service.evaluate(source.insert([{ value: 1 }]), {
              id: "1",
              wait: false,
            });

            const seen = yield* Effect.forkChild(Effect.andThen(first, service.snapshot(Values)));

            // The later insert requests the calls for 2 and 3 as one batch.
            const second = yield* service.evaluate(source.insert([{ value: 2 }, { value: 3 }]), {
              id: "2",
              wait: false,
            });

            yield* Deferred.succeed(requested, undefined);

            // The answer for 1 makes the first insert need 2, and the answer for 2 makes it need 3.
            yield* service
              .evaluate(Query.from(next.logicalCalls).select((c) => ({ status: c.status })))
              .pipe(
                Effect.repeat({
                  until: (rows) => rows.some((r) => Predicate.isTagged(r.status, "Succeeded")),
                }),
              );

            yield* Deferred.succeed(moved, undefined);
            yield* Deferred.await(blocked);
            yield* TestClock.adjust(1);
            yield* Deferred.succeed(release, undefined);
            const { rows } = yield* Fiber.join(seen);
            expect(batches).toContain("2,3");
            expect(rows).toContainEqual({ value: 4 });
            yield* second;
            const all = yield* service.snapshot(Values);

            expect(multiset(all.rows)).toEqual(
              multiset([{ value: 4 }, { value: 5 }, { value: 6 }]),
            );
          }).pipe(Effect.provide(engine(pipeline)));
        }),
    );
  }

  it.effect.prop(
    `${name}: only the selected branch creates demand, with or without an installed view`,
    { selected: flags, installed: Schema.Boolean },
    ({ selected, installed }) =>
      Effect.gen(function* () {
        const source = Inbox.make("Source", {
          schema: Schema.Struct({ id: Schema.Int, selected: Schema.Boolean }),
        });

        const calls: number[] = [];

        const score = Fn.make("Score", {
          input: Schema.Int,
          output: Schema.Int,
          run: (id) =>
            Effect.sync(() => {
              calls.push(id);
              return id;
            }),
        });

        const query = Query.from(source).select((r) => ({
          score: Query.when(r.selected, score.call(r.id)).otherwise(-1),
        }));

        const Scores = View.make("Scores", { query });

        const pipeline = Pipeline.make("Branches", {
          inboxes: [source],
          functions: [score],
          views: installed ? [Scores] : [],
          outboxes: [],
        });

        const inputs = selected.map((selected, id) => ({ id, selected }));
        const expected = inputs.filter((r) => r.selected).map((r) => r.id);

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          yield* service.evaluate(source.insert(inputs), { id: "1" });
          expect(multiset(calls)).toEqual(multiset(installed ? expected : []));
          const alias = View.make("Unregistered", { query });
          const missing = yield* Effect.flip(service.snapshot(alias));
          expect(missing._tag).toBe("EngineError");

          if (installed) {
            const snapshot = yield* service.snapshot(Scores);

            const rejected = yield* service
              .subscribe(alias, snapshot.cursor)
              .pipe(Stream.runDrain, Effect.flip);

            expect(rejected._tag).toBe("EngineError");
          }

          expect(multiset(calls)).toEqual(multiset(installed ? expected : []));
          const rows = yield* service.evaluate(query);

          expect(multiset(rows)).toEqual(
            multiset(inputs.map((r) => ({ score: r.selected ? r.id : -1 }))),
          );

          expect(multiset(calls)).toEqual(multiset(expected));
        }).pipe(Effect.provide(engine(pipeline)));
      }),
  );

  it.effect.prop(
    `${name}: retries preserve per-input budgets across physical batches`,
    {
      failures: Arbitrary.array(Arbitrary.schema(Schema.Literals([0, 1, 2, 3])), {
        minLength: 2,
        maxLength: 7,
      }),
      maxSize: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
    },
    ({ failures, maxSize }) =>
      Effect.gen(function* () {
        const source = Inbox.make("Source", { schema: Schema.Struct({ id: Schema.Int }) });
        const attempts = failures.map(() => 0);

        const score = Fn.make("Score", {
          input: Schema.Int,
          output: Schema.Int,
          error: Schema.String,
          retry: { maxAttempts: 3 },
          batch: { maxSize, maxWait: 0 },
          run: (ids) =>
            Effect.sync(() =>
              ids.map((id) => {
                attempts[id] = attempts[id]! + 1;
                return attempts[id]! <= failures[id]! ? Result.fail("busy") : Result.succeed(id);
              }),
            ),
        });

        const query = Query.from(source).select((r) => ({ id: score.call(r.id) }));

        const Scores = View.make("Scores", { query });

        const pipeline = Pipeline.make("Retries", {
          inboxes: [source],
          functions: [score],
          views: [Scores],
          outboxes: [],
        });

        const rows = failures.map((_, id) => ({ id }));

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          yield* service.evaluate(source.insert(rows), { id: "1" });
          const snapshot = yield* service.snapshot(Scores);

          expect(multiset(snapshot.rows)).toEqual(
            multiset(rows.filter(({ id }) => failures[id]! < 3)),
          );

          expect(attempts).toEqual(failures.map((count) => Math.min(3, count + 1)));
        }).pipe(Effect.provide(engine(pipeline)));
      }),
  );

  it.effect.prop(
    `${name}: only a new observation key starts a fresh call across a demand gap`,
    { inFlight: Schema.Boolean, observation: Schema.String },
    ({ inFlight, observation }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();

        const events = Inbox.make("Events", {
          schema: Schema.Struct({
            id: Schema.String,
            at: Schema.Int,
            observation: Schema.String,
            active: Schema.Boolean,
          }),
        });

        let runs = 0;

        const read = Fn.make("Read", {
          input: events.schema,
          key: ["id", "observation"],
          output: Schema.Int,
          run: () =>
            Effect.gen(function* () {
              const answer = ++runs;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              return answer;
            }),
        });

        const results = View.make("Results", {
          query: Query.from(events)
            .latestBy(
              (e) => e.id,
              (e) => e.at,
            )
            .where((e) => e.active)
            .select((e) => ({ answer: read.call(e) })),
        });

        const pipeline = Pipeline.make("Observations", {
          inboxes: [events],
          functions: [read],
          views: [results],
          outboxes: [],
        });

        yield* Effect.gen(function* () {
          const service = yield* pipeline;

          const insert = (at: number, active: boolean, key = observation) =>
            service.evaluate(events.insert([{ id: "a", at, observation: key, active }]), {
              id: String(at),
              wait: false,
            });

          const first = yield* insert(1, true);
          yield* Deferred.await(started);

          if (!inFlight) {
            yield* Deferred.succeed(release, undefined);
            yield* first;
          }

          yield* Effect.asVoid(insert(2, false));
          const empty = yield* service.snapshot(results);
          expect(empty.rows).toEqual([]);
          const again = yield* insert(3, true);

          if (inFlight) {
            yield* Deferred.succeed(release, undefined);
          }

          yield* again;
          const reused = yield* service.snapshot(results);
          expect(reused.rows).toEqual([{ answer: 1 }]);
          const fresh = yield* insert(4, true, `${observation}!`);
          yield* fresh;
          const updated = yield* service.snapshot(results);
          expect(updated.rows).toEqual([{ answer: 2 }]);
          expect(runs).toBe(2);
        }).pipe(Effect.provide(engine(pipeline)));
      }),
  );

  it.effect.prop(
    `${name}: installed demand joins an in-flight finite call`,
    { value: Schema.Int, nested: Schema.Boolean },
    ({ value, nested }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const schema = Schema.Struct({ value: Schema.Int });
        const source = Inbox.make("Source", { schema });
        const live = Inbox.make("Live", { schema });
        let calls = 0;

        const slow = Fn.make("Slow", {
          input: Schema.Int,
          output: Schema.Int,
          run: (input) =>
            Effect.gen(function* () {
              calls++;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              return input;
            }),
        });

        const parent = Fn.make("Parent", {
          input: Schema.Int,
          output: Schema.Int,
          run: (n) => slow(n),
        });

        const query = Query.from(live).select((r) => ({ value: slow.call(r.value) }));
        const history = Query.from(slow.logicalCalls).select((c) => ({ status: c.status }));

        const Results = View.make("Result", { query });
        const History = View.make("History", { query: history });

        const pipeline = Pipeline.make("Shared", {
          inboxes: [source, live],
          functions: [slow, parent],
          views: [Results, History],
          outboxes: [],
        });

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          yield* service.evaluate(source.insert([{ value }]), { id: "1" });

          const evaluation = yield* service.evaluate(
            Query.from(source).select((r) => ({ value: (nested ? parent : slow).call(r.value) })),
            { wait: false },
          );

          yield* Deferred.await(started);
          const during = yield* service.snapshot(History);
          const { Running, Succeeded } = slow.logicalCalls.schema.fields.status.cases;
          expect(during.rows).toEqual([{ status: Running.make({}) }]);
          yield* service.evaluate(source.insert([]), { id: "unrelated" });
          const next = yield* service.evaluate(live.insert([{ value }]), { id: "2", wait: false });
          const waiting = yield* next.pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          expect(waiting.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(release, undefined);
          const rows = yield* evaluation;
          yield* Fiber.join(waiting);
          const snapshot = yield* service.snapshot(Results);
          expect(multiset(snapshot.rows)).toEqual(multiset([{ value }]));
          expect(multiset(rows)).toEqual(multiset(snapshot.rows));
          expect(calls).toBe(1);
          const after = yield* service.snapshot(History);
          expect(multiset(after.rows)).toEqual(multiset([{ status: Succeeded.make({ value }) }]));
        }).pipe(Effect.provide(engine(pipeline)));
      }),
  );

  it.effect.prop(
    `${name}: an interrupted worker consumes its attempt without stranding the evaluation`,
    {
      budget: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
      nested: Schema.Boolean,
    },
    ({ budget, nested }) =>
      Effect.gen(function* () {
        const jobs = Inbox.make("Jobs", { schema: Schema.Struct({ id: Schema.Int }) });
        let attempts = 0;

        const fn = Fn.make("Interrupt", {
          input: Schema.Int,
          output: Schema.Int,
          retry: { maxAttempts: budget },
          run: (id) => (++attempts === 1 ? Effect.interrupt : Effect.succeed(id)),
        });

        const parent = Fn.make("Parent", {
          input: Schema.Int,
          output: Schema.Int,
          run: (id) => fn(id),
        });

        const output = View.make("Output", {
          query: Query.from(jobs).select((r) => ({
            id: nested ? parent.call(r.id) : fn.call(r.id),
          })),
        });

        const pipeline = Pipeline.make("Interrupt", {
          inboxes: [jobs],
          functions: [fn, parent],
          views: [output],
          outboxes: [],
        });

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          yield* service.evaluate(jobs.insert([{ id: 1 }]), { id: "one" });

          const calls = yield* service.evaluate(
            Query.from(fn.logicalCalls).select((r) => ({ status: r.status })),
          );

          const { Indeterminate, Succeeded } = fn.logicalCalls.schema.fields.status.cases;
          const status = budget === 1 ? Indeterminate.make({}) : Succeeded.make({ value: 1 });
          expect(calls).toEqual([{ status }]);

          const parents = yield* service.evaluate(
            Query.from(parent.logicalCalls).select((r) => ({ status: r.status })),
          );

          expect(parents).toEqual(nested ? calls : []);
          expect(attempts).toBe(Math.min(2, budget));
        }).pipe(Effect.provide(engine(pipeline)));
      }),
  );

  it.effect.prop(
    `${name}: pending inference leaves inboxes and execution queryable over a fixed set of inputs`,
    { copies: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })), value: Schema.Int },
    ({ copies, value }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const source = Inbox.make("Source", { schema: Schema.Struct({ value: Schema.Int }) });
        const calls: number[] = [];

        const slow = Fn.make("Slow", {
          input: Schema.Int,
          output: Schema.Int,
          run: (input) =>
            Effect.gen(function* () {
              calls.push(input);
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              return input;
            }),
        });

        const raw = Query.from(source).select((r) => r);
        const result = Query.from(source).select((r) => ({ value: slow.call(r.value) }));
        const status = Query.from(slow.logicalCalls).select((c) => ({ status: c.status._tag }));

        const Raw = View.make("Raw", { query: raw });
        const Status = View.make("Status", { query: status });
        const Results = View.make("Result", { query: result });

        const pipeline = Pipeline.make("Progress", {
          inboxes: [source],
          functions: [slow],
          views: [Raw, Status, Results],
          outboxes: [],
        });

        const rows = Array.from({ length: copies }, () => ({ value }));

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const first = yield* service.evaluate(source.insert(rows), { id: "first", wait: false });
          yield* Deferred.await(started);
          const inFlight = yield* service.snapshot(Status);
          expect(inFlight.rows).toEqual([{ status: "Running" }]);
          const before = yield* service.snapshot(Results);
          expect(before.rows).toEqual([]);
          const evaluation = yield* service.evaluate(raw, { wait: false });

          const duplicate = yield* service.evaluate(source.insert(rows), {
            id: "first",
            wait: false,
          });

          expect(duplicate.id).toBe(first.id);

          const next = yield* service.evaluate(source.insert([{ value }]), {
            id: "next",
            wait: false,
          });

          const accepted = yield* service.snapshot(Raw);
          expect(multiset(accepted.rows)).toEqual(multiset([...rows, { value }]));
          yield* Deferred.succeed(release, undefined);
          yield* next;
          const pinned = yield* evaluation;
          expect(multiset(pinned)).toEqual(multiset(rows));
          const repeated = yield* evaluation;
          expect(multiset(repeated)).toEqual(multiset(pinned));
          const after = yield* service.snapshot(Results);
          expect(multiset(after.rows)).toEqual(multiset(accepted.rows));
          expect(multiset(calls)).toEqual(multiset([value]));
        }).pipe(Effect.provide(engine(pipeline)));
      }),
  );
}
