import { expect, it } from "@effect/vitest";
import { Fn, Inbox, Outbox, Pipeline, Query, View } from "@tractorbeam/sdk";
import type * as PipelineEngine from "@tractorbeam/sdk/PipelineEngine";
import type { Change } from "@tractorbeam/sdk/Query";
import type * as Worker from "@tractorbeam/sdk/Worker";
import * as Arbitrary from "effect/Arbitrary";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { choices, data, doubling, generate, L, normalize, R, sqlite } from "./generatedQueries.ts";
import { apply, encode } from "./rows.ts";

/**
 * Builds a backend's engine for any pipeline, as `layerMemory` does. `R` is
 * the durable storage the engine needs, which outlives an engine restart.
 */
export type Engine<R = never, E = PipelineEngine.EngineError> = <P extends Worker.Implemented, Id>(
  pipeline: P & {
    layer: Layer.Layer<Id, PipelineEngine.EngineError, PipelineEngine.PipelineEngine>;
  },
) => Layer.Layer<Id, E, R | Layer.Services<Worker.Dependencies<P>>>;

const flags = Arbitrary.array(Arbitrary.schema(Schema.Boolean), { maxLength: 12 });

const multiset = (rows: readonly unknown[]) => rows.map((row) => encode(row)).toSorted();

/**
 * Checks generated queries against SQLite. With `storage`, each run builds
 * the storage once and restarts the engine on it midway.
 */
export function properties<E, R, SE>(
  name: string,
  ...args: [engine: Engine<never, E>] | [engine: Engine<R, E>, storage: Layer.Layer<R, SE>]
) {
  if (args.length === 1) {
    return suite(name, args[0], Layer.empty, false);
  }

  return suite(name, args[0], args[1], true);
}

function suite<E, R, SE>(
  name: string,
  engine: Engine<R, E>,
  storage: Layer.Layer<R, SE>,
  reopen: boolean,
) {
  const durable = Effect.provide(storage);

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

        const receipt = yield* service.send(
          source,
          "one",
          inputs.map((items) => ({ pages: items })),
        );

        yield* receipt.await;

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

        const attempts = yield* service.query(
          Query.from(extract.attempts).select((r) => ({
            attempt: r.attempt,
            id: r.physicalCallId,
          })),
        );

        expect(attempts.every((a) => a.attempt === 1)).toBe(true);

        const edges = yield* service.query(
          Query.from(extract.dependencies).select((r) => ({
            child: r.childLogicalCallId,
            id: r.physicalCallId,
          })),
        );

        expect(new Set(edges.map((e) => e.child)).size).toBe(unique.size);
        expect(edges.every((e) => attempts.some((a) => a.id === e.id))).toBe(true);
      }).pipe(Effect.provide(engine(pipeline)), durable);
    },
  );

  it.effect.prop(
    `${name}: a receipt follows downstream work but excludes a later blocked call`,
    {
      copies: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
    },
    ({ copies }) =>
      Effect.gen(function* () {
        const source = Inbox.make("Source", { schema: Schema.Struct({ value: Schema.Int }) });
        const first = yield* Deferred.make<void>();
        const later = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();

        const classify = Fn.make("Classify", {
          input: Schema.Int,
          output: Schema.Int,
          run: (value) =>
            Effect.gen(function* () {
              if (value === 2) {
                yield* Deferred.succeed(started, undefined);
              }

              yield* Deferred.await(value === 1 ? first : later);
              return value;
            }),
        });

        const double = Fn.make("Double", {
          input: Schema.Int,
          output: Schema.Int,
          run: (n) => Effect.succeed(n * 2),
        });

        const query = Query.from(source).select((row) => ({
          value: double.call(classify.call(row.value)),
        }));

        const delivered: number[] = [];

        const mirror = Outbox.make("Mirror", {
          query,
          to: ({ changes }) =>
            Effect.sync(() => {
              for (const change of changes) {
                delivered.push(change.row.value);
              }
            }),
        });

        const pipeline = Pipeline.make("Progress", {
          inboxes: [source],
          functions: [classify, double],
          outboxes: [mirror],
        });

        yield* Effect.gen(function* () {
          const service = yield* pipeline;

          const receipt = yield* service.send(
            source,
            "one",
            Array.from({ length: copies }, () => ({ value: 1 })),
          );

          const next = yield* service.send(source, "two", [{ value: 2 }]);
          yield* Deferred.await(started);
          yield* Deferred.succeed(first, undefined);
          yield* receipt.await;
          const duplicate = yield* service.send(source, "one", []);
          yield* duplicate.await;
          expect(delivered).toEqual(Array(copies).fill(2));
          yield* Deferred.succeed(later, undefined);
          yield* next.await;
          expect(delivered).toEqual([...Array(copies).fill(2), 4]);
        }).pipe(Effect.provide(engine(pipeline)), durable);
      }),
  );

  it.effect.prop(
    `${name}: a retry reaches a healthy destination while a peer and another destination wait`,
    {
      failures: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
      reverse: Schema.Boolean,
    },
    ({ failures, reverse }) =>
      Effect.gen(function* () {
        const source = Inbox.make("Jobs", { schema: Schema.Struct({ id: Schema.Int }) });
        const release = yield* Deferred.make<void>();
        const healthy = yield* Deferred.make<number>();
        const recovered = yield* Deferred.make<void>();
        let calls = 0;

        const process = Fn.make("Process", {
          input: Schema.Int,
          output: Schema.Int,
          error: Schema.Literal("busy"),
          retry: { maxAttempts: 4 },
          run: (id) =>
            Effect.gen(function* () {
              if (id === 1) {
                yield* Deferred.await(release);
              } else if (++calls <= failures) {
                return yield* Effect.fail("busy" as const);
              }

              return id;
            }),
        });

        const query = Query.from(source).select((r) => ({ id: process.call(r.id) }));
        const deliveries: string[] = [];

        const flaky = Outbox.make("Flaky", {
          query,
          to: ({ deliveryId }) =>
            Effect.gen(function* () {
              deliveries.push(deliveryId);

              if (deliveries.length === 1) {
                return yield* Effect.fail("offline");
              }

              yield* Deferred.succeed(recovered, undefined);
            }),
        });

        const mirror = Outbox.make("Mirror", {
          query,
          to: ({ changes }) => Deferred.succeed(healthy, changes[0]!.row.id).pipe(Effect.asVoid),
        });

        const pipeline = Pipeline.make("Independent", {
          inboxes: [source],
          functions: [process],
          outboxes: [flaky, mirror],
        });

        yield* Effect.gen(function* () {
          const service = yield* pipeline;

          const receipt = yield* service.send(
            source,
            "jobs",
            (reverse ? [2, 1] : [1, 2]).map((id) => ({ id })),
          );

          const failure = yield* Effect.flip(receipt.await);
          const delivered = yield* Deferred.await(healthy);
          expect(failure._tag).toBe("EngineError");
          expect(delivered).toBe(2);
          expect(calls).toBe(failures + 1);
          yield* TestClock.adjust("1 second");
          yield* Deferred.await(recovered);
          expect(deliveries).toEqual([deliveries[0], deliveries[0]]);
          yield* Deferred.succeed(release, undefined);
          const duplicate = yield* service.send(source, "jobs", []);
          yield* duplicate.await;
          expect(deliveries).toHaveLength(3);
        }).pipe(Effect.provide(engine(pipeline)), durable);
      }),
  );

  it.effect(`${name}: an outbox that uses up its attempts stops without blocking another`, () =>
    Effect.gen(function* () {
      const source = Inbox.make("Jobs", { schema: Schema.Struct({ id: Schema.Int }) });
      const query = Query.from(source).select((r) => ({ id: r.id }));
      const attempts: string[] = [];
      const mirrored = yield* Queue.unbounded<number>();

      const broken = Outbox.make("Broken", {
        query,
        to: ({ deliveryId }) =>
          Effect.suspend(() => {
            attempts.push(deliveryId);
            return Effect.fail("offline");
          }),
      });

      const mirror = Outbox.make("Mirror", {
        query,
        to: ({ changes }) =>
          Effect.forEach(changes, (c) => Queue.offer(mirrored, c.row.id), { concurrency: 1 }),
      });

      const pipeline = Pipeline.make("DeadLetter", {
        inboxes: [source],
        functions: [],
        outboxes: [broken, mirror],
      });

      // Later receipts fail at once, the healthy outbox still delivers, and
      // the broken one never sends again.
      const stopped = (id: number) =>
        Effect.gen(function* () {
          const service = yield* pipeline;
          const receipt = yield* service.send(source, String(id), [{ id }]);
          const failure = yield* Effect.flip(receipt.await);
          const delivered = yield* Queue.take(mirrored);
          expect(Schema.is(Outbox.Undeliverable)(failure.cause)).toBe(true);
          expect(failure.cause).toMatchObject({ outbox: "Broken", attempts: 10 });
          expect(delivered).toBe(id);
          yield* TestClock.adjust("1 hour");
          expect(attempts).toHaveLength(10);
        });

      const exhaust = Effect.gen(function* () {
        const service = yield* pipeline;
        const receipt = yield* service.send(source, "1", [{ id: 1 }]);
        const failure = yield* Effect.flip(receipt.await);
        const delivered = yield* Queue.take(mirrored);
        expect(failure._tag).toBe("EngineError");
        expect(delivered).toBe(1);

        for (let i = 0; i < 100 && attempts.length < 10; i++) {
          yield* TestClock.adjust("10 seconds");
        }

        yield* TestClock.adjust("1 hour");
        expect(new Set(attempts).size).toBe(1);
        yield* stopped(2);
      });

      // A restart on the same storage resumes the undeliverable state.
      yield* Effect.gen(function* () {
        yield* exhaust.pipe(Effect.provide(engine(pipeline)));

        if (reopen) {
          yield* stopped(3).pipe(Effect.provide(engine(pipeline)));
        }
      }).pipe(durable);
    }),
  );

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
          const receipt = yield* service.send(source, "1", inputs);
          yield* receipt.await;
          expect(multiset(calls)).toEqual(multiset(installed ? expected : []));
          const alias = View.make("Unregistered", { query });
          const missing = yield* Effect.flip(service.snapshot(alias));
          expect(missing._tag).toBe("EngineError");

          if (installed) {
            const snapshot = yield* service.snapshot(Scores);

            const rejected = yield* service
              .subscribe(alias, snapshot.frontier)
              .pipe(Stream.runDrain, Effect.flip);

            expect(rejected._tag).toBe("EngineError");
          }

          expect(multiset(calls)).toEqual(multiset(installed ? expected : []));
          const rows = yield* service.query(query);

          expect(multiset(rows)).toEqual(
            multiset(inputs.map((r) => ({ score: r.selected ? r.id : -1 }))),
          );

          expect(multiset(calls)).toEqual(multiset(expected));
        }).pipe(Effect.provide(engine(pipeline)), durable);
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
          const receipt = yield* service.send(source, "1", rows);
          yield* receipt.await;
          const snapshot = yield* service.snapshot(Scores);

          expect(multiset(snapshot.rows)).toEqual(
            multiset(rows.filter(({ id }) => failures[id]! < 3)),
          );

          expect(attempts).toEqual(failures.map((count) => Math.min(3, count + 1)));
        }).pipe(Effect.provide(engine(pipeline)), durable);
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

          const send = (at: number, active: boolean, key = observation) =>
            service.send(events, String(at), [{ id: "a", at, observation: key, active }]);

          const first = yield* send(1, true);
          yield* Deferred.await(started);

          if (!inFlight) {
            yield* Deferred.succeed(release, undefined);
            yield* first.await;
          }

          yield* send(2, false);
          const empty = yield* service.snapshot(results);
          expect(empty.rows).toEqual([]);
          const again = yield* send(3, true);

          if (inFlight) {
            yield* Deferred.succeed(release, undefined);
          }

          yield* again.await;
          const reused = yield* service.snapshot(results);
          expect(reused.rows).toEqual([{ answer: 1 }]);
          const fresh = yield* send(4, true, `${observation}!`);
          yield* fresh.await;
          const updated = yield* service.snapshot(results);
          expect(updated.rows).toEqual([{ answer: 2 }]);
          expect(runs).toBe(2);
        }).pipe(Effect.provide(engine(pipeline)), durable);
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
          const first = yield* service.send(source, "1", [{ value }]);
          yield* first.await;

          const evaluation = yield* service.query(
            Query.from(source).select((r) => ({ value: (nested ? parent : slow).call(r.value) })),
            { wait: false },
          );

          yield* Deferred.await(started);
          const during = yield* service.snapshot(History);
          expect(during.rows).toEqual([{ status: "running" }]);
          const unrelated = yield* service.send(source, "unrelated", []);
          yield* unrelated.await;
          const next = yield* service.send(live, "2", [{ value }]);
          const waiting = yield* next.await.pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          expect(waiting.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(release, undefined);
          const rows = yield* evaluation.await;
          yield* Fiber.join(waiting);
          const snapshot = yield* service.snapshot(Results);
          expect(multiset(snapshot.rows)).toEqual(multiset([{ value }]));
          expect(multiset(rows)).toEqual(multiset(snapshot.rows));
          expect(calls).toBe(1);
          const after = yield* service.snapshot(History);
          expect(after.rows).toEqual([{ status: "succeeded" }]);
        }).pipe(Effect.provide(engine(pipeline)), durable);
      }),
  );

  it.effect.prop(
    `${name}: an interrupted worker consumes its attempt without stranding the receipt`,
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
          const receipt = yield* service.send(jobs, "one", [{ id: 1 }]);
          yield* receipt.await;

          const calls = yield* service.query(
            Query.from(fn.logicalCalls).select((r) => ({ status: r.status })),
          );

          expect(calls).toEqual([{ status: budget === 1 ? "indeterminate" : "succeeded" }]);

          const parents = yield* service.query(
            Query.from(parent.logicalCalls).select((r) => ({ status: r.status })),
          );

          expect(parents).toEqual(nested ? calls : []);
          expect(attempts).toBe(Math.min(2, budget));
        }).pipe(Effect.provide(engine(pipeline)), durable);
      }),
  );

  it.effect.prop(
    `${name}: pending inference leaves inboxes and execution queryable at a fixed input frontier`,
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
        const status = Query.from(slow.logicalCalls).select((c) => ({ status: c.status }));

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
          const first = yield* service.send(source, "first", rows);
          yield* Deferred.await(started);
          const inFlight = yield* service.snapshot(Status);
          expect(inFlight.rows).toEqual([{ status: "running" }]);
          const before = yield* service.snapshot(Results);
          expect(before.rows).toEqual([]);
          const evaluation = yield* service.query(raw, { wait: false });
          const duplicate = yield* service.send(source, "first", rows);
          expect(duplicate.id).toBe(first.id);
          const next = yield* service.send(source, "next", [{ value }]);
          const accepted = yield* service.snapshot(Raw);
          expect(multiset(accepted.rows)).toEqual(multiset([...rows, { value }]));
          yield* Deferred.succeed(release, undefined);
          yield* next.await;
          const pinned = yield* evaluation.await;
          expect(multiset(pinned)).toEqual(multiset(rows));
          const after = yield* service.snapshot(Results);
          expect(after.rows).toEqual(accepted.rows);
          expect(multiset(calls)).toEqual(multiset([value]));
        }).pipe(Effect.provide(engine(pipeline)), durable);
      }),
  );

  // SQLite is a second, independent implementation of the same relations. A
  // disagreement is a finding about one of them, decided against ENGINE.md.
  it.effect.prop(
    `${name}: generated queries return the same rows, with duplicates, as SQLite`,
    { query: choices, left: data.left, right: data.right },
    ({ query, left, right }) =>
      Effect.gen(function* () {
        const generated = generate(query);
        const context = `${generated.text}\n\n${generated.sql}`;
        const { calls, Double } = doubling();

        const pipeline = Pipeline.make("Generated", {
          inboxes: [L, R],
          functions: [Double],
          outboxes: [],
        });

        const exit = yield* Effect.gen(function* () {
          const service = yield* pipeline;
          yield* service.send(L, "left", left);
          yield* service.send(R, "right", right);
          return yield* service.query(generated.query);
        }).pipe(Effect.provide(engine(pipeline)), durable, Effect.exit);

        if (Exit.isFailure(exit)) {
          expect.fail(`${context}\n\nThe engine failed: ${Cause.pretty(exit.cause)}`);
        }

        const expected = normalize(sqlite(generated.sql, left, right), generated.columns);
        expect(normalize(exit.value, generated.columns), context).toEqual(expected);

        expect(new Set(calls).size, `${context}\n\nDouble ran twice for one input`).toBe(
          calls.length,
        );
      }),
  );

  // Engines owe a pipeline the same rows regardless of batching, retries,
  // delivery failures and restarts, and an exact change history between snapshots.
  it.effect.prop(
    `${name}: batches, retries, failed deliveries and restarts preserve every observation`,
    {
      query: choices,
      left: data.left,
      right: data.right,
      cuts: flags,
      retries: flags,
      failures: flags,
      restart: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 }))),
    },
    ({ query, left, right, cuts, retries, failures, restart }) =>
      Effect.gen(function* () {
        const generated = generate(query);
        const context = `${generated.text}\n\n${generated.sql}`;
        const { calls, Double } = doubling();

        const attempts: { deliveryId: string; changes: readonly Change<unknown>[] }[] = [];
        let failure = 0;

        const Out = Outbox.make("Out", {
          query: generated.query,
          // The destination may fail after receiving a delivery, as on a lost acknowledgment.
          to: (batch) => {
            attempts.push(batch);
            return failures[failure++] ? Effect.fail("acknowledgment lost") : Effect.void;
          },
        });

        const Output = View.make("Output", { query: generated.query });

        const pipeline = Pipeline.make("GeneratedChanges", {
          inboxes: [L, R],
          functions: [Double],
          views: [Output],
          outboxes: [Out],
        });

        const batches: (typeof left)[] = [];

        for (const [index, row] of left.entries()) {
          if (!batches.length || cuts[index]) {
            batches.push([]);
          }

          batches.at(-1)!.push(row);
        }

        // Redeliver the same input after an acknowledgment loss. Acceptance
        // keeps its original ID even if delivery subsequently fails.
        const appends = [
          { id: "right", send: (service: Pipeline.Service) => service.send(R, "right", right) },
          ...batches.map((rows, i) => ({
            id: `left-${i}`,
            send: (service: Pipeline.Service) => service.send(L, `left-${i}`, rows),
          })),
        ];

        const appendUntilAccepted = (service: Pipeline.Service, item: (typeof appends)[number]) =>
          Effect.gen(function* () {
            const receipt = yield* item.send(service).pipe(
              Effect.flatMap((accepted) => Effect.as(accepted.await, accepted.id)),
              Effect.retry({ times: failures.length }),
              Effect.orDie,
              Effect.forkChild,
            );

            yield* TestClock.adjust("1 second").pipe(
              Effect.repeat({ until: () => receipt.pollUnsafe() !== undefined }),
            );

            return yield* Fiber.join(receipt);
          });

        const receipts = new Map<string, string>();
        const snapshots: { frontier: string; rows: readonly unknown[] }[] = [];

        const run = (from: number, to: number) =>
          Effect.gen(function* () {
            const service = yield* pipeline;

            for (const [index, item] of appends.slice(from, to).entries()) {
              const receipt = yield* appendUntilAccepted(service, item);
              const snapshot = yield* service.snapshot(Output).pipe(Effect.orDie);
              receipts.set(item.id, receipt);
              snapshots.push(snapshot);

              // Retrying an accepted batch returns its receipt and adds nothing.
              if (retries[from + index]) {
                const earlier = appends[Math.floor((from + index) / 2)]!;
                const again = yield* appendUntilAccepted(service, earlier);

                expect(again, context).toBe(receipts.get(earlier.id));
                const after = yield* service.snapshot(Output).pipe(Effect.orDie);
                expect(after, context).toEqual(snapshots.at(-1));
              }
            }

            return service;
          });

        const frames = (from: number) => Effect.flatMap(run(from, appends.length), framesFrom);

        function framesFrom(service: Pipeline.Service) {
          const last = snapshots.at(-1)!;

          return Effect.forEach(
            snapshots.filter((s) => s.frontier !== last.frontier),
            (start) =>
              service.subscribe(Output, start.frontier).pipe(
                Stream.take(1),
                Stream.runCollect,
                Effect.orDie,
                Effect.map(([frame]) => ({ start, frame: frame! })),
              ),
            { concurrency: 1 },
          );
        }

        // Storage outlives both engine lifetimes, like a file on disk.
        const Engine = engine(pipeline);
        const lifetime = Math.min(restart, appends.length);

        const observed = yield* (
          reopen
            ? Effect.gen(function* () {
                yield* run(0, lifetime).pipe(Effect.provide(Engine));
                return yield* frames(lifetime).pipe(Effect.provide(Engine));
              })
            : frames(0).pipe(Effect.provide(Engine))
        ).pipe(durable);

        const last = snapshots.at(-1)!;
        const expected = normalize(sqlite(generated.sql, left, right), generated.columns);
        expect(normalize(last.rows as never, generated.columns), context).toEqual(expected);

        // A frame takes any earlier snapshot to the latest one, occurrence by occurrence.
        for (const { start, frame } of observed) {
          expect(frame.frontier, context).toBe(last.frontier);
          expect(multiset(apply(start.rows, frame.changes)), context).toEqual(multiset(last.rows));
        }

        // A retried delivery keeps its ID and payload. Distinct deliveries, in
        // order, rebuild the materialized result from nothing, so a destination
        // that deduplicates by ID converges.
        const delivered = new Map<string, readonly Change<unknown>[]>();

        for (const { deliveryId, changes } of attempts) {
          const previous = delivered.get(deliveryId);
          expect(previous ?? changes, context).toEqual(changes);
          delivered.set(deliveryId, changes);
        }

        expect(multiset(apply([], [...delivered.values()].flat())), context).toEqual(
          multiset(last.rows),
        );

        // Durable outcomes survive batches and restarts: no argument runs twice.
        expect(new Set(calls).size, `${context}\n\nDouble ran twice for one input`).toBe(
          calls.length,
        );
      }),
  );
}
