import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import {
  coalesce,
  count,
  div,
  eq,
  Fn,
  Inbox,
  isNotNull,
  LocalPipelineEngine,
  Outbox,
  Pipeline,
  Query,
  sum,
  View,
} from "@tractorbeam/pipelines";
import { EngineError } from "@tractorbeam/pipelines/PipelineEngine";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { describe } from "vitest";

const Sql = SqliteClient.layer({ filename: ":memory:" });
// Each regression quotes the documented promise it checks.

const Jobs = Inbox.make("Jobs", { schema: Schema.Struct({ id: Schema.String }) });
const jobs = Query.from(Jobs).select((job) => ({ id: job.id }));

// The insert must still be waiting when the upstream result is visible.
const finishDownstream = Effect.fnUntraced(function* (
  insert: Effect.Effect<void, EngineError>,
  release: Deferred.Deferred<void>,
) {
  const waiting = yield* Effect.forkChild(insert);
  yield* TestClock.adjust(1);
  expect(waiting.pollUnsafe()).toBeUndefined();
  yield* Deferred.succeed(release, undefined);
  return yield* Fiber.join(waiting);
});

describe("broken promises", () => {
  // ENGINE.md: an insert's wait "returns `void` after outstanding work through
  // that input finishes, including downstream calls it unlocks".
  it.effect("an insert waits for its embedding when a stale revision asked for it first", () =>
    Effect.gen(function* () {
      const Docs = Inbox.make("Docs", {
        schema: Schema.Struct({ key: Schema.String, revision: Schema.Int, text: Schema.String }),
      });

      const newestRead = yield* Deferred.make<void>();
      const embedding = yield* Deferred.make<void>();
      const embedded = yield* Deferred.make<void>();

      const Read = Fn.make("Read", {
        input: Docs.schema,
        output: Schema.String,
        run: (doc) =>
          (doc.revision === 2 ? Deferred.await(newestRead) : Effect.void).pipe(Effect.as(doc.text)),
      });

      const Embed = Fn.make("Embed", {
        input: Schema.String,
        output: Schema.String,
        run: (text) =>
          Deferred.succeed(embedding, undefined).pipe(
            Effect.andThen(Deferred.await(embedded)),
            Effect.as(`<${text}>`),
          ),
      });

      const Texts = View.make("Texts", {
        query: Query.from(Docs).select((doc) => ({
          key: doc.key,
          revision: doc.revision,
          text: Read.call(doc),
        })),
      });

      const Current = View.make("Current", {
        query: Query.from(Texts)
          .distinctOn(
            (doc) => doc.key,
            (doc) => [Query.desc(doc.revision)],
          )
          .select((doc) => ({ revision: doc.revision, vector: Embed.call(doc.text) })),
      });

      const pipeline = Pipeline.make("Index", {
        inboxes: [Docs],
        functions: [Read, Embed],
        views: [Texts, Current],
        outboxes: [],
      });

      yield* Effect.gen(function* () {
        const service = yield* pipeline;
        const doc = { key: "guide", text: "hello" };

        const newest = yield* service.evaluate(Docs.insert([{ ...doc, revision: 2 }]), {
          wait: false,
        });

        const stale = yield* service.evaluate(Docs.insert([{ ...doc, revision: 1 }]), {
          wait: false,
        });

        yield* Deferred.await(embedding);
        yield* Deferred.succeed(newestRead, undefined);

        yield* service
          .snapshot(Texts)
          .pipe(Effect.repeat({ until: ({ rows }) => rows.length === 2 }));

        yield* finishDownstream(newest, embedded);
        const { rows } = yield* service.snapshot(Current);
        expect(rows).toEqual([{ revision: 2, vector: "<hello>" }]);
        yield* stale;
      }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
    }),
  );

  // The count changes when "b" arrives, but "a" alone already needs the label.
  it.effect("an insert waits for a call that uses part of a changed aggregate", () =>
    Effect.gen(function* () {
      const read = yield* Deferred.make<void>();
      const labelling = yield* Deferred.make<void>();
      const labelled = yield* Deferred.make<void>();

      const Kind = Fn.make("Kind", {
        input: Schema.String,
        output: Schema.String,
        run: (id) => (id === "a" ? Deferred.await(read) : Effect.void).pipe(Effect.as("document")),
      });

      const Label = Fn.make("Label", {
        input: Schema.Boolean,
        output: Schema.String,
        run: () =>
          Deferred.succeed(labelling, undefined).pipe(
            Effect.andThen(Deferred.await(labelled)),
            Effect.as("some"),
          ),
      });

      const Counts = View.make("Counts", {
        query: Query.from(Query.from(Jobs).select((job) => ({ kind: Kind.call(job.id) })))
          .groupBy((job) => ({ kind: job.kind }))
          .aggregate(() => ({ jobs: count() })),
      });

      const Labels = View.make("Labels", {
        query: Query.from(Counts).select((group) => ({
          label: Label.call(isNotNull(group.jobs)),
        })),
      });

      const pipeline = Pipeline.make("Labelling", {
        inboxes: [Jobs],
        functions: [Kind, Label],
        views: [Counts, Labels],
        outboxes: [],
      });

      yield* Effect.gen(function* () {
        const service = yield* pipeline;
        const a = yield* service.evaluate(Jobs.insert([{ id: "a" }]), { wait: false });
        const b = yield* service.evaluate(Jobs.insert([{ id: "b" }]), { wait: false });
        yield* Deferred.await(labelling);
        yield* Deferred.succeed(read, undefined);

        yield* service
          .snapshot(Counts)
          .pipe(Effect.repeat({ until: ({ rows }) => rows[0]?.jobs === 2 }));

        yield* finishDownstream(a, labelled);
        const { rows } = yield* service.snapshot(Labels);
        expect(rows).toEqual([{ label: "some" }]);
        yield* b;
      }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
    }),
  );

  // "a" alone would divide by zero, but the pipeline never publishes that state.
  it.live("a query that would fail on earlier inputs alone doesn't stop the engine", () =>
    Effect.gen(function* () {
      const scored = yield* Deferred.make<void>();

      const Score = Fn.make("Score", {
        input: Schema.String,
        output: Schema.Finite,
        run: (id) => (id === "a" ? Deferred.await(scored).pipe(Effect.as(0)) : Effect.succeed(1)),
      });

      const Scores = View.make("Scores", {
        query: Query.from(Jobs).select((job) => ({ score: Score.call(job.id) })),
      });

      const Total = View.make("Total", {
        query: Query.from(Scores).aggregate((job) => ({ score: sum(job.score) })),
      });

      const Share = View.make("Share", {
        query: Query.from(Total).select((all) => ({
          share: div(coalesce(all.score, 1), coalesce(all.score, 1)),
        })),
      });

      const pipeline = Pipeline.make("Shares", {
        inboxes: [Jobs],
        functions: [Score],
        views: [Scores, Total, Share],
        outboxes: [],
      });

      yield* Effect.gen(function* () {
        const service = yield* pipeline;
        const a = yield* service.evaluate(Jobs.insert([{ id: "a" }]), { wait: false });
        const b = yield* service.evaluate(Jobs.insert([{ id: "b" }]), { wait: false });

        yield* service.snapshot(Total).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("5 millis"),
            until: ({ rows }) => rows[0]?.score === 1,
          }),
        );

        yield* Deferred.succeed(scored, undefined);
        yield* a;
        const { rows } = yield* service.snapshot(Share);
        expect(rows).toEqual([{ share: 1 }]);
        yield* b;
      }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
    }),
  );

  // ENGINE.md: an insert's wait covers "downstream calls it unlocks". "a" alone would
  // divide by zero, so only the position of the shared call says that "a" needs it.
  it.effect("an insert waits for a call it reuses in a query that fails on its inputs alone", () =>
    Effect.gen(function* () {
      const scored = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const labelled = yield* Deferred.make<void>();

      const Score = Fn.make("Score", {
        input: Schema.String,
        output: Schema.Finite,
        run: (id) => (id === "a" ? Deferred.await(scored).pipe(Effect.as(0)) : Effect.succeed(1)),
      });

      const Label = Fn.make("Label", {
        input: Schema.NullOr(Schema.Finite),
        output: Schema.String,
        run: (share) =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(labelled)),
            Effect.as(`share ${share}`),
          ),
      });

      const Scores = View.make("Scores", {
        query: Query.from(Jobs).select((job) => ({ score: Score.call(job.id) })),
      });

      const Total = View.make("Total", {
        query: Query.from(Scores).aggregate((job) => ({ score: sum(job.score) })),
      });

      const Labels = View.make("Labels", {
        query: Query.from(Scores)
          .crossJoin(Total)
          .select(({ right: all }) => ({
            label: Label.call(div(coalesce(all.score, 1), coalesce(all.score, 1))),
          })),
      });

      const pipeline = Pipeline.make("Labels", {
        inboxes: [Jobs],
        functions: [Score, Label],
        views: [Scores, Total, Labels],
        outboxes: [],
      });

      yield* Effect.gen(function* () {
        const service = yield* pipeline;
        const a = yield* service.evaluate(Jobs.insert([{ id: "a" }]), { wait: false });
        const b = yield* service.evaluate(Jobs.insert([{ id: "b" }]), { wait: false });
        yield* Deferred.await(started);
        yield* Deferred.succeed(scored, undefined);
        yield* service.snapshot(Scores).pipe(Effect.repeat({ until: (s) => s.rows.length === 2 }));
        yield* finishDownstream(a, labelled);
        const { rows } = yield* service.snapshot(Labels);
        expect(rows).toEqual([{ label: "share 1" }, { label: "share 1" }]);
        yield* b;
      }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
    }),
  );

  // docs/reference/fn.md: "Handler defects and protocol errors stop the
  // affected calls". docs/reference/outbox.md, `Succeeded`: "Tractorbeam
  // recorded the acknowledgement."
  it.live(
    "a handler defect fails the insert with EngineError but preserves an independent write",
    () =>
      Effect.gen(function* () {
        const writing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const applied = yield* Deferred.make<string>();

        const Broken = Fn.make("Broken", {
          input: Schema.String,
          output: Schema.String,
          run: () => Deferred.await(writing).pipe(Effect.andThen(Effect.die(new Error("bug")))),
        });

        const Out = Outbox.make("Out", {
          query: jobs,
          to: ({ changes }) =>
            Deferred.succeed(writing, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(Deferred.succeed(applied, changes[0]!.row.id)),
              Effect.asVoid,
            ),
        });

        const pipeline = Pipeline.make("Isolation", {
          inboxes: [Jobs],
          functions: [Broken],
          views: [
            View.make("Results", {
              query: Query.from(Jobs).select((job) => ({ value: Broken.call(job.id) })),
            }),
          ],
          outboxes: [Out],
        });

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const failure = yield* Effect.flip(service.evaluate(Jobs.insert([{ id: "a" }])));
          expect(failure).toBeInstanceOf(EngineError);

          yield* Deferred.succeed(release, undefined);
          const written = yield* Deferred.await(applied);
          expect(written).toBe("a");

          const deliveries = yield* service
            .evaluate(Query.from(Out.deliveries).select((d) => ({ status: d.status })))
            .pipe(
              Effect.delay("10 millis"),
              Effect.repeat({ until: ([delivery]) => delivery?.status._tag !== "Running" }),
            );

          expect(deliveries).toEqual([{ status: { _tag: "Succeeded" } }]);
        }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
      }),
  );

  // docs/reference/outbox.md, `Retrying`: "The last attempt failed. [...]
  // Tractorbeam will retry automatically."
  it.live("a destination defect leaves the delivery Stopped", () =>
    Effect.gen(function* () {
      const Out = Outbox.make("Out", { query: jobs, to: () => Effect.die(new Error("bug")) });

      const pipeline = Pipeline.make("Crashing", {
        inboxes: [Jobs],
        functions: [],
        outboxes: [Out],
      });

      const deliveries = yield* Effect.gen(function* () {
        const service = yield* pipeline;
        yield* service.evaluate(Jobs.insert([{ id: "a" }]));

        return yield* service
          .evaluate(Query.from(Out.deliveries).select((d) => ({ tag: d.status._tag })))
          .pipe(
            Effect.delay("10 millis"),
            Effect.repeat({ until: ([delivery]) => !/Queued|Running/u.test(delivery!.tag) }),
          );
      }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));

      expect(deliveries).toEqual([{ tag: "Stopped" }]);
    }),
  );

  // docs/reference/fn.md: "On the final attempt, a declared failure yields
  // `Failed`; a missing reply yields `Indeterminate`."
  it.live("a declared failure stays a failure when a deploy lowers maxAttempts", () =>
    Effect.gen(function* () {
      const Parse = Fn.make("Parse", {
        input: Schema.String,
        output: Schema.String,
        error: Schema.String,
      });

      const open = (maxAttempts: number) => {
        const pipeline = Pipeline.make("Deploys", {
          inboxes: [Jobs],
          functions: [
            Parse.toLayer({
              retry: { maxAttempts, initialDelay: "1 hour" },
              run: () => Effect.fail("invalid document"),
            }),
          ],
          views: [
            View.make("Parsed", {
              query: Query.from(Jobs).select((job) => ({ value: Parse.call(job.id) })),
            }),
          ],
          outboxes: [],
        });

        const status = Query.from(Parse.logicalCalls).select((c) => ({ status: c.status }));

        return Effect.gen(function* () {
          const service = yield* pipeline;

          yield* service.evaluate(Jobs.insert([{ id: "a" }]), { wait: false }).pipe(Effect.asVoid);

          // The attempt has ended once the call is no longer unfinished work
          // that is about to start or running.
          return yield* service.evaluate(status).pipe(
            Effect.delay("10 millis"),
            Effect.repeat({
              until: ([call]) => call !== undefined && !/Queued|Running/u.test(call.status._tag),
            }),
          );
        }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline)));
      };

      const deploys = Effect.andThen(open(2), open(1));

      const calls = yield* deploys.pipe(Effect.provide(Sql));

      expect(calls).toEqual([{ status: { _tag: "Failed", error: "invalid document" } }]);
    }),
  );

  // packages/pipelines/test/Query.types.ts checks the same rule at compile time.
  it("a join on a captured column is rejected", () => {
    const Orders = Inbox.make("Orders", { schema: Schema.Struct({ id: Schema.Int }) });
    const Refunds = Inbox.make("Refunds", { schema: Schema.Struct({ id: Schema.Int }) });

    const refunded = () => {
      const orders = Query.from(Orders);
      type Order = Parameters<Parameters<typeof orders.where>[0]>[0];
      let order: Order | undefined;

      return orders
        .where((row) => {
          order = row;
          return eq(row.id, row.id);
        })
        .join(Refunds, (_, refund) => eq(order!.id, refund.id))
        .select((row) => ({ id: row.left.id }));
    };

    expect(refunded).toThrow(/belongs to another row/);
  });
});
