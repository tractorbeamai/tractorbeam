import { expect, it } from "@effect/vitest";
import * as SDK from "@tractorbeam/pipelines";
import { Fn, Inbox, Outbox, Pipeline, Query, Resource, View, Worker } from "@tractorbeam/pipelines";
import type * as PipelineEngine from "@tractorbeam/pipelines/PipelineEngine";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { delivered } from "./delivered.ts";
import type { Engine as PipelineLayer, Implemented } from "./properties.ts";
import { apply, encode as canonical } from "./rows.ts";

export { properties } from "./properties.ts";

/** Builds a fresh engine for a worker, with backend dependencies supplied. */
export interface Engine<Error> {
  <E, Services, Resources extends string>(
    worker: Worker.Worker<E, Services, Resources>,
  ): Layer.Layer<PipelineEngine.PipelineEngine, Error | E, Services | Resources>;
}

// A snapshot has no implicit order. Compare rows as multisets.
const sorted = <A>(rows: readonly A[]) => rows.toSorted(Order.mapInput(Order.String, canonical));

const expectRows = <A>(actual: readonly A[], expected: readonly A[]) =>
  expect(sorted(actual)).toEqual(sorted(expected));

// Folds the net changes an engine reports for one query. Every folded result
// must equal a committed state at or after the previous match, so a batch can
// combine commits but can never split or reorder them.
function replica<A>(initial: readonly A[] = []) {
  let rows = [...initial];
  const states = [canonical(sorted(rows))];
  let at = 0;

  const current = () => at === states.length - 1;

  return {
    current,
    commit: (state: readonly A[]) => {
      const next = canonical(sorted(state));

      if (next !== states.at(-1)) {
        states.push(next);
      }
    },
    apply: (changes: readonly Query.Change<A>[]) => {
      rows = apply(rows, changes);

      const folded = canonical(sorted(rows));
      at = states.indexOf(folded, at);
      expect(at, `no committed state matches ${folded}`).not.toBe(-1);
      return current();
    },
  };
}

type Replica<A> = ReturnType<typeof replica<A>>;

// Waits until the changes reach the last committed state. They may arrive in
// any grouping, so callers commit each state they want to observe.
const follow = <A, E>(view: Replica<A>, updates: Stream.Stream<readonly Query.Change<A>[], E>) =>
  view.current()
    ? Effect.void
    : updates.pipe(
        Stream.takeUntil((changes) => view.apply(changes)),
        Stream.runDrain,
        Effect.tap(() => Effect.sync(() => expect(view.current()).toBe(true))),
      );

// Subscribes in the background, so a test can follow one subscription across commits.
const subscribed = Effect.fnUntraced(function* <A, E>(changes: Stream.Stream<A, E>) {
  const queue = yield* Queue.unbounded<A>();

  yield* changes.pipe(
    Stream.runForEach((change) => Queue.offer(queue, change)),
    Effect.forkChild,
  );

  return Stream.fromQueue(queue);
});

// A destination deduplicates deliveries by ID, which must keep their payload.
function destination<A>() {
  const queue = Effect.runSync(Queue.unbounded<readonly Query.Change<A>[]>());
  const received = new Map<string, readonly Query.Change<A>[]>();
  const view = replica<A>();

  return {
    to: (batch: { readonly deliveryId: string; readonly changes: readonly Query.Change<A>[] }) =>
      Effect.suspend(() => {
        const previous = received.get(batch.deliveryId);

        if (previous) {
          expect(batch.changes).toEqual(previous);
          return Effect.void;
        }

        received.set(batch.deliveryId, batch.changes);
        return Queue.offer(queue, batch.changes);
      }),
    rows: () => apply([], [...received.values()].flat()),
    // Waits until the deliveries reach the given committed state.
    follow: (state: readonly A[]) =>
      Effect.gen(function* () {
        view.commit(state);

        while (!view.current()) {
          const changes = yield* Queue.take(queue);
          view.apply(changes);
        }
      }),
  };
}

const Requests = Inbox.make("Requests", {
  schema: Schema.Struct({ id: Schema.String, text: Schema.String }),
  key: (request) => request.id,
});

const a = { id: "a", text: "hello" };
const b = { id: "b", text: "hello" };

const Events = Inbox.make("Events", {
  schema: Schema.Struct({
    id: Schema.String,
    at: Schema.Finite,
    value: Schema.String,
    deleted: Schema.Boolean,
  }),
});

const row = (at: number, value: string, id = "a") => ({
  id,
  at,
  value,
  deleted: value === "deleted",
});

const current = Query.from(Events)
  .distinctOn(
    (r) => r.id,
    (r) => [Query.desc(r.at)],
  )
  .where((r) => Query.eq(r.deleted, false));

/**
 * Registers example-based contract tests for an engine. Each test builds a
 * fresh engine. The examples check observable results, identities and
 * outcomes, never batch composition, frame grouping or row order.
 */
export function suite<E>(name: string, engine: Engine<E>) {
  function layer<P extends Implemented, Id>(
    pipeline: P & {
      layer: Layer.Layer<Id, PipelineEngine.EngineError, PipelineEngine.PipelineEngine>;
    },
  ) {
    return pipeline.layer.pipe(Layer.provide(engine(Worker.from(pipeline))));
  }

  it.effect(
    `${name}: repeated findings count once per trace and a new leader displaces the old one`,
    () => {
      const findings = Inbox.make("Findings", {
        schema: Schema.Struct({
          id: Schema.String,
          items: Schema.Array(Schema.Struct({ name: Schema.String, score: Schema.Int })),
        }),
      });

      const totals = Query.from(findings)
        .unnest((r) => ({ item: r.items }))
        .where((r) => Query.or(Query.gt(r.item.score, 5), Query.eq(r.item.name, "b")))
        .groupBy((r) => ({ name: r.item.name }))
        .aggregate((r) => ({
          occurrences: Query.count(),
          traces: Query.count(Query.distinct(r.id)),
        }));

      const ranked = Query.from(totals).orderBy((r) => [Query.desc(r.traces), Query.asc(r.name)]);
      const leader = ranked.limit(1).select((r) => r);
      const board = destination<{ name: string; occurrences: number; traces: number }>();

      const Board = Outbox.make("Board", { query: leader, to: board.to });

      const pipeline = Pipeline.make("Leaderboard", {
        inboxes: [findings],
        functions: [],
        outboxes: [Board],
      });

      return Effect.gen(function* () {
        const service = yield* pipeline;
        const high = { name: "a", score: 6 };
        const low = { name: "b", score: 0 };

        yield* service.evaluate(
          findings.insert([
            { id: "1", items: [low, high, high, { name: "0", score: 5 }] },
            { id: "2", items: [] },
          ]),
        );

        const previous = { name: "a", occurrences: 2, traces: 1 };
        const first = yield* service.evaluate(leader);
        expect(first).toEqual([previous]);
        yield* board.follow(first);

        const ambiguous = Query.from(totals)
          .orderBy((r) => [Query.desc(r.traces)])
          .limit(1)
          .select((r) => r);

        const failure = yield* Effect.flip(service.evaluate(ambiguous));
        expect(failure._tag).toBe("EngineError");

        yield* service.evaluate(findings.insert([{ id: "3", items: [low] }]));

        const second = yield* service.evaluate(leader);
        expect(second).toEqual([{ name: "b", occurrences: 2, traces: 2 }]);
        yield* board.follow(second);

        const empty = yield* service.evaluate(ranked.limit(0).select((r) => r));
        expect(empty).toEqual([]);
        expect(() => ranked.limit(-1)).toThrow(RangeError);
      }).pipe(Effect.provide(layer(pipeline)));
    },
  );

  it.effect(`${name}: only failed calls retry, no sooner than their capped delays`, () => {
    const seen: { text: string; at: number; execution: SDK.Execution["Service"] }[] = [];

    const score = Fn.make("Score", {
      input: Schema.String,
      output: Schema.Int,
      error: Schema.Literal("busy"),
      retry: { maxAttempts: 4, initialDelay: 10, multiplier: 3, maxDelay: 25 },
      run: (text) =>
        Effect.gen(function* () {
          const execution = yield* SDK.Execution;
          const at = yield* Clock.currentTimeMillis;
          seen.push({ text, at, execution });

          if (text === "blocked" || (text === "slow" && execution.members[0].attempt < 4)) {
            return yield* Effect.fail("busy" as const);
          }

          return text.length;
        }),
    });

    const query = Query.from(Requests).select((r) => ({ size: score.call(r.text) }));

    const pipeline = Pipeline.make("Retry", {
      inboxes: [Requests],
      functions: [score],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;

      yield* service.evaluate(
        Requests.insert([a, { ...b, text: "slow" }, { id: "c", text: "blocked" }]),
      );

      const evaluation = yield* service.evaluate(query, { wait: false });
      const reading = yield* Effect.forkChild(evaluation);

      // Committing each attempt can yield to the SQL driver before the
      // next backoff starts. Advance through those sleeps as they register.
      yield* TestClock.adjust(1).pipe(
        Effect.repeat({ until: () => reading.pollUnsafe() !== undefined }),
      );

      const rows = yield* Fiber.join(reading);
      expectRows(rows, [{ size: 5 }, { size: 4 }]);
      const slow = seen.filter((s) => s.text === "slow");
      expect(slow.map((s) => s.execution.members[0].attempt)).toEqual([1, 2, 3, 4]);

      for (const [i, delay] of [10, 25, 25].entries()) {
        expect(slow[i + 1]!.at - slow[i]!.at).toBeGreaterThanOrEqual(delay);
      }

      expect(new Set(slow.map((s) => s.execution.members[0].logicalCallId)).size).toBe(1);
      expect(new Set(slow.map((s) => s.execution.physicalCallId)).size).toBe(4);
      // The typed failure is a durable outcome, so a later read reuses it.
      yield* service.evaluate(query);
      expect(seen.filter((s) => s.text === "blocked")).toHaveLength(4);
      expect(seen.filter((s) => s.text === "hello")).toHaveLength(1);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(
    `${name}: exhausted timeouts leave an indeterminate call without a typed failure`,
    () => {
      const attempts: number[] = [];
      const started = Effect.runSync(Queue.unbounded<number>());

      const score = Fn.make("Score", {
        input: Schema.String,
        output: Schema.Int,
        timeout: 50,
        retry: { maxAttempts: 2 },
        run: () =>
          Effect.gen(function* () {
            const execution = yield* SDK.Execution;
            attempts.push(execution.members[0].attempt);
            yield* Queue.offer(started, execution.members[0].attempt);
            return attempts.length > 2 ? 42 : yield* Effect.never;
          }),
      });

      const query = Query.from(Requests).select((r) => ({ size: score.call(r.text) }));

      const pipeline = Pipeline.make("Timeout", {
        inboxes: [Requests],
        functions: [score],
        outboxes: [],
      });

      return Effect.gen(function* () {
        const service = yield* pipeline;
        yield* service.evaluate(Requests.insert([a]));
        const evaluation = yield* service.evaluate(query, { wait: false });
        const reading = yield* Effect.forkChild(evaluation);
        const initial = yield* Queue.take(started);
        expect(initial).toBe(1);
        yield* TestClock.adjust(50);
        const retry = yield* Queue.take(started);
        expect(retry).toBe(2);
        yield* TestClock.adjust(49);
        expect(reading.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
        const first = yield* Fiber.join(reading);
        const next = yield* service.evaluate(query);
        expect(first).toEqual([]);
        expect(next).toEqual([]);
        const calls = yield* service.evaluate(Query.from(score.logicalCalls).select((c) => c));
        const { Indeterminate } = score.logicalCalls.schema.fields.status.cases;
        expect(calls.map((c) => c.status)).toEqual([Indeterminate.make({})]);
        expect(attempts).toEqual([1, 2]);
      }).pipe(Effect.provide(layer(pipeline)));
    },
  );

  it.effect(`${name}: a mixed batch retries only failed calls and exposes every attempt`, () => {
    const batches: string[][] = [];

    const score = Fn.make("Score", {
      input: Schema.String,
      output: Schema.Int,
      error: Schema.Struct({ invalid: Schema.String }),
      retry: { maxAttempts: 2 },
      batch: { maxSize: 3, maxWait: 0 },
      run: (inputs) =>
        Effect.map(SDK.Execution, ({ members }) => {
          batches.push([...inputs]);
          return inputs.map((text, i) =>
            text === "bad" || (text === "slow" && members[i]!.attempt === 1)
              ? Result.fail({ invalid: text })
              : Result.succeed(text.length),
          );
        }),
    });

    const errors = Query.from(score.logicalCalls)
      .where((c) => Query.eq(c.status._tag, "Failed"))
      .select((c) => ({ key: c.memoKey, input: c.input, error: c.status.error }));

    const values = Query.from(Requests).select((r) => ({ size: score.call(r.text) }));
    const failed = View.make("Failed", { query: errors });
    const sizes = View.make("Sizes", { query: values });
    const failures = destination<typeof failed.schema.Type>();
    const results = destination<typeof sizes.schema.Type>();
    const Results = Outbox.make("Results", { query: values, to: results.to });
    const Failures = Outbox.make("Failures", { query: errors, to: failures.to });

    const pipeline = Pipeline.make("Mixed", {
      inboxes: [Requests],
      functions: [score],
      views: [failed, sizes],
      outboxes: [Results, Failures],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;

      yield* service.evaluate(
        Requests.insert([
          a,
          { ...b, text: "slow" },
          { id: "c", text: "bad" },
          { id: "d", text: "bad" },
        ]),
      );

      const snapshot = yield* service.snapshot(sizes);
      const queried = yield* service.evaluate(values);
      expectRows(snapshot, [{ size: 5 }, { size: 4 }]);
      expectRows(queried, snapshot);
      yield* delivered(service, Results);
      expectRows(results.rows(), snapshot);

      const rejected = yield* service.snapshot(failed);
      const reported = yield* service.evaluate(errors);
      expect(rejected).toMatchObject([{ input: "bad", error: { invalid: "bad" } }]);
      expect(reported).toEqual(rejected);
      yield* delivered(service, Failures);
      expect(failures.rows()).toEqual(rejected);

      const missing = Query.from(Requests)
        .join(failed, (r, c) => Query.eq(score.memoKey(r.text), c.key))
        .select(({ left, right }) => ({ id: left.id, error: right.error }));

      const affected = yield* service.evaluate(missing);

      expectRows(affected, [
        { id: "c", error: { invalid: "bad" } },
        { id: "d", error: { invalid: "bad" } },
      ]);

      const physical = yield* service.evaluate(Query.from(score.physicalCalls).select((c) => c));

      const attempts = yield* service.evaluate(
        Query.from(score.physicalCalls)
          .unnest((p) => ({ member: p.members }))
          .select((p) => ({
            physicalCallId: p.physicalCallId,
            logicalCallId: p.member.logicalCallId,
            attempt: p.member.attempt,
            result: p.member.result,
          })),
      );

      const logical = yield* service.evaluate(Query.from(score.logicalCalls).select((c) => c));
      const inputs = new Map(logical.map((c) => [c.logicalCallId, c.input]));

      expectRows(
        physical.map((p) => p.members.map((c) => inputs.get(c.logicalCallId)).sort()),
        batches.map((batch) => batch.toSorted()),
      );

      expectRows(
        attempts.map(({ logicalCallId, attempt, result }) => ({
          input: inputs.get(logicalCallId),
          attempt,
          result,
        })),
        [
          { input: "hello", attempt: 1, result: Option.some(Result.succeed(5)) },
          { input: "slow", attempt: 1, result: Option.some(Result.fail({ invalid: "slow" })) },
          { input: "slow", attempt: 2, result: Option.some(Result.succeed(4)) },
          { input: "bad", attempt: 1, result: Option.some(Result.fail({ invalid: "bad" })) },
          { input: "bad", attempt: 2, result: Option.some(Result.fail({ invalid: "bad" })) },
        ],
      );

      expect(new Set(attempts.map((c) => c.physicalCallId))).toEqual(
        new Set(physical.map((c) => c.physicalCallId)),
      );

      // Three logical calls; the two "bad" rows share one key.
      expect(new Set(attempts.map((c) => c.logicalCallId)).size).toBe(3);
      expect(batches.every((batch) => batch.length <= 3)).toBe(true);
      const profile = yield* service.evaluate(Fn.profile(score));

      expect(profile).toEqual([
        {
          logicalCalls: 3,
          succeeded: 2,
          failed: 1,
          other: 0,
          physicalCalls: batches.length,
          attempts: 5,
          retries: 2,
        },
      ]);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: downstream functions never consume partial aggregates`, () => {
    const seen: number[] = [];

    const length = Fn.make("Length", {
      input: Schema.String,
      output: Schema.Int,
      run: (text) => Effect.succeed(text.length),
    });

    const record = Fn.make("Record", {
      input: Schema.Int,
      output: Schema.Int,
      run: (n) =>
        Effect.sync(() => {
          seen.push(n);
          return n;
        }),
    });

    const pipeline = Pipeline.make("AggregateCalls", {
      inboxes: [Requests],
      functions: [length, record],
      outboxes: [],
    });

    const totals = Query.from(Requests).aggregate((r) => ({
      total: Query.sum(length.call(r.text)),
    }));

    const query = Query.from(totals).select((t) => ({
      size: record.call(Query.coalesce(t.total, 0)),
    }));

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Requests.insert([a, b]));
      const result = yield* service.evaluate(query);
      expect(result).toEqual([{ size: 10 }]);
      expect(seen).toEqual([10]);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: equal groups share an array input regardless of arrival order`, () => {
    const vectors = Inbox.make("Vectors", {
      schema: Schema.Struct({ group: Schema.String, vector: Schema.Array(Schema.Finite) }),
    });

    const collection = Schema.Array(vectors.schema.fields.vector);

    const collect = Fn.make("Collect", {
      input: collection,
      output: collection,
      run: (values) => Effect.succeed(values),
    });

    const grouped = Query.from(vectors)
      .groupBy((r) => ({ group: r.group }))
      .aggregate((r) => ({
        values: Query.arrayAgg(r.vector),
        unique: Query.arrayAgg(Query.distinct(r.vector)),
      }));

    const groups = Query.from(grouped).select((g) => ({
      values: collect.call(g.values),
      unique: g.unique,
    }));

    const pipeline = Pipeline.make("Collections", {
      inboxes: [vectors],
      functions: [collect],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;

      const empty = yield* service.evaluate(
        Query.from(vectors).aggregate((v) => ({ all: Query.arrayAgg(v) })),
      );

      expect(empty).toEqual([{ all: [] }]);
      const x = [3, 4];
      const y = [0, -2];

      yield* service.evaluate(vectors.insert([x, y, y].map((vector) => ({ group: "a", vector }))));

      yield* service.evaluate(vectors.insert([y, y, x].map((vector) => ({ group: "b", vector }))));

      const result = yield* service.evaluate(groups);
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual(result[1]);
      expectRows(result[0]!.values, [x, y, y]);
      expectRows(result[0]!.unique, [x, y]);

      const calls = yield* service.evaluate(
        Query.from(collect.logicalCalls).select((c) => ({ input: c.input })),
      );

      expect(calls).toHaveLength(1);

      const pairs = Query.from(vectors)
        .join(vectors, (a, b) => Query.lt(Query.cosineSimilarity(a.vector, b.vector), 0))
        .select(({ left, right }) => ({
          score: Query.cosineSimilarity(left.vector, right.vector),
        }));

      const scores = yield* service.evaluate(pairs);
      expect(scores).toEqual(Array.from({ length: 16 }, () => ({ score: -0.8 })));
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: nested joins resolve both inputs and preserve row multiplicity`, () => {
    const history = View.make("History", {
      query: Query.from(Events).select((e) => ({ id: e.id, cost: e.at })),
    });

    const joined = Query.from(Requests)
      .leftJoin(history, (r, h) => Query.eq(r.id, h.id))
      .select(({ left, right }) => ({ request: left.id, cost: right.cost }));

    const summary = Query.from(joined).aggregate((j) => ({
      rows: Query.count(),
      matched: Query.count(j.cost),
      prices: Query.count(Query.distinct(j.cost)),
      total: Query.sum(j.cost),
      unique: Query.sum(Query.distinct(j.cost)),
    }));

    const Summary = View.make("Summary", { query: summary });

    const pipeline = Pipeline.make("Join", {
      inboxes: [Requests, Events],
      views: [Summary, history],
      functions: [],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Requests.insert([a, b]));
      const empty = yield* service.snapshot(Summary);
      expect(empty).toEqual([{ rows: 2, matched: 0, prices: 0, total: null, unique: null }]);

      yield* service.evaluate(Events.insert([row(3, "x"), row(3, "y"), row(8, "z", "c")]));

      const result = yield* service.snapshot(Summary);
      expect(result).toEqual([{ rows: 3, matched: 2, prices: 1, total: 6, unique: 3 }]);

      const unique = yield* service.evaluate(
        Query.from(joined)
          .select((j) => ({ cost: j.cost }))
          .distinct(),
      );

      expectRows(unique, [{ cost: 3 }, { cost: null }]);

      const matches = yield* service.evaluate(
        Query.from(Requests)
          .join(history, (r, h) => Query.eq(r.id, h.id))
          .select(({ right }) => ({ cost: right.cost })),
      );

      expect(matches).toEqual([{ cost: 3 }, { cost: 3 }]);

      const present = yield* service.evaluate(
        Query.from(Requests)
          .whereExists(history, (r, h) => Query.eq(r.id, h.id))
          .select((r) => ({ id: r.id })),
      );

      const missing = yield* service.evaluate(
        Query.from(Requests)
          .whereNotExists(history, (r, h) => Query.eq(r.id, h.id))
          .select((r) => ({ id: r.id })),
      );

      expect(present).toEqual([{ id: "a" }]);
      expect(missing).toEqual([{ id: "b" }]);

      const pairs = yield* service.evaluate(
        Query.from(Requests)
          .crossJoin(summary)
          .select(({ left, right }) => ({ id: left.id, rows: right.rows })),
      );

      expectRows(pairs, [
        { id: "a", rows: 3 },
        { id: "b", rows: 3 },
      ]);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: running totals use partition order independently of arrival order`, () => {
    const pipeline = Pipeline.make("Window", { inboxes: [Events], functions: [], outboxes: [] });

    const usage = Query.from(Events).select((e) => ({
      id: e.id,
      at: e.at,
      paid: Query.mul(e.at, 2),
    }));

    const running = Query.from(usage).select((u) => ({
      id: u.id,
      at: u.at,
      spent: Query.sum(u.paid).over({ partitionBy: u.id, orderBy: u.at }),
    }));

    const debt = Query.from(running)
      .where((u) => Query.gt(u.at, 1))
      .select((u) => ({
        id: u.id,
        debt: Query.greatest(Query.sub(Query.coalesce(u.spent, 0), u.at), 4),
      }));

    return Effect.gen(function* () {
      const service = yield* pipeline;

      yield* service.evaluate(Events.insert([row(3, "x"), row(3, "deleted", "b"), row(1, "y")]));

      const result = yield* service.evaluate(debt);

      expectRows(result, [
        { id: "a", debt: 5 },
        { id: "b", debt: 4 },
      ]);

      // A tie within a partition has no defined running total.
      yield* service.evaluate(Events.insert([row(3, "tie")]));

      const failed = yield* Effect.flip(service.evaluate(debt));
      expect(failed._tag).toBe("EngineError");

      // The tie fails even where no row reads the window.
      const unread = Query.from(usage).select((u) => ({
        spent: Query.coalesce(
          Query.div(u.at, 1),
          Query.count().over({ partitionBy: u.id, orderBy: u.at }),
        ),
      }));

      const untaken = yield* Effect.flip(service.evaluate(unread));
      expect(untaken._tag).toBe("EngineError");
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: grouped summaries track replacements and preserve multiplicity`, () => {
    const totals = current
      .groupBy((e) => ({ label: e.value }))
      .aggregate((e) => ({
        copies: Query.count(),
        total: Query.sum(e.at),
        first: Query.min(e.at),
        last: Query.max(e.at),
      }));

    const summary = Query.from(Events).aggregate((e) => ({
      copies: Query.count(),
      ids: Query.count(Query.distinct(e.id)),
      total: Query.sum(e.at),
      first: Query.min(e.at),
      last: Query.max(e.at),
    }));

    const Totals = View.make("Totals", { query: totals });

    const pipeline = Pipeline.make("Aggregate", {
      inboxes: [Events],
      functions: [],
      views: [Totals],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      const empty = yield* service.evaluate(summary);
      expect(empty).toEqual([{ copies: 0, ids: 0, total: null, first: null, last: null }]);
      const grouped = yield* service.evaluate(totals);
      expect(grouped).toEqual([]);

      yield* service.evaluate(Events.insert([row(2, "x"), row(5, "x", "b"), row(1, "y", "c")]));

      const before = yield* service.snapshot(Totals);

      expectRows(before, [
        { label: "x", copies: 2, total: 7, first: 2, last: 5 },
        { label: "y", copies: 1, total: 1, first: 1, last: 1 },
      ]);

      yield* service.evaluate(Events.insert([row(6, "y"), row(7, "deleted", "b")]));

      const after = yield* service.snapshot(Totals);
      expect(after).toEqual([{ label: "y", copies: 2, total: 7, first: 1, last: 6 }]);
      const all = yield* service.evaluate(summary);
      expect(all).toEqual([{ copies: 5, ids: 3, total: 21, first: 1, last: 7 }]);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: one-shot queries share demand without publishing results`, () => {
    const calls: string[] = [];

    const label = (id: string) =>
      Fn.make(id, {
        input: Schema.String,
        output: Schema.String,
        run: (text) =>
          Effect.sync(() => {
            calls.push(id);
            return text.toUpperCase();
          }),
      });

    const Cached = label("Cached");
    const Other = label("Other");
    const texts = Query.from(Requests).select((r) => ({ text: r.text }));
    const Texts = View.make("Texts", { query: texts });

    const query = Query.from(Texts).select((r) => ({
      cached: Cached.call(r.text),
      other: Other.call(r.text),
    }));

    const mirror = destination<{ text: string }>();
    const Mirror = Outbox.make("Mirror", { query: texts, to: mirror.to });
    const history = Query.from(Cached.logicalCalls).select((r) => ({ status: r.status }));

    const History = View.make("History", { query: history });

    const pipeline = Pipeline.make("AdHoc", {
      inboxes: [Requests],
      functions: [Cached, Other],
      views: [Texts, History],
      outboxes: [Mirror],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Requests.insert([a, b]));
      const before = yield* service.snapshot(Texts);
      yield* mirror.follow(before);
      expect(calls).toEqual([]);
      const result = { cached: "HELLO", other: "HELLO" };
      const first = yield* service.evaluate(query);
      const installed = yield* service.snapshot(History);
      const observed = yield* service.evaluate(history);
      const { Succeeded } = Cached.logicalCalls.schema.fields.status.cases;
      expect(installed).toEqual([{ status: Succeeded.make({ value: result.cached }) }]);
      expect(observed).toEqual(installed);
      const second = yield* service.evaluate(query);
      expect(first).toEqual([result, result]);
      expect(second).toEqual([result, result]);

      const direct = yield* service.evaluate(
        Query.from(Requests).select((r) => ({ value: Cached.call(r.text) })),
      );

      expect(direct).toEqual([{ value: "HELLO" }, { value: "HELLO" }]);

      expect(calls.toSorted()).toEqual(["Cached", "Other"]);

      // The calls for a and b enter history while this query waits for them.
      // Only the next evaluation should see them as inputs.
      const expand = Query.from(History)
        .crossJoin(Requests)
        .select(({ right }) => ({ value: Cached.call(right.id) }));

      const original = yield* service.evaluate(expand);
      const expanded = yield* service.evaluate(expand);
      expectRows(original, [{ value: "A" }, { value: "B" }]);
      expectRows(expanded, [...original, ...original, ...original]);

      const after = yield* service.snapshot(Texts);
      expectRows(after, before);
      const unpublished = yield* Effect.flip(service.snapshot(View.make("Unpublished", { query })));
      const unknown = yield* Effect.flip(service.evaluate(current.select((r) => ({ id: r.id }))));
      expect(unpublished._tag).toBe("EngineError");
      expect(unknown._tag).toBe("EngineError");
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: append-only history drives replacements and deletions atomically`, () => {
    const history = Query.from(Events).select((e) => ({ at: e.at }));
    const latest = current.select((e) => ({ value: e.value }));
    const mirror = destination<{ value: string }>();
    const Mirror = Outbox.make("Mirror", { query: latest, to: mirror.to });

    const History = View.make("History", { query: history });
    const Latest = View.make("Latest", { query: latest });

    const pipeline = Pipeline.make("CDC", {
      inboxes: [Events],
      functions: [],
      views: [History, Latest],
      outboxes: [Mirror],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      const live = replica<{ value: string }>();
      const updates = yield* subscribed(service.subscribe(Latest));

      // "late" arrives after "published" but sorts before it.
      for (const [at, value, expected] of [
        [1, "draft", "draft"],
        [3, "published", "published"],
        [2, "late", "published"],
      ] as const) {
        yield* service.evaluate(Events.insert([row(at, value)]));

        const state = yield* service.snapshot(Latest);
        expect(state).toEqual([{ value: expected }]);
        live.commit(state);
        yield* follow(live, updates);
        yield* mirror.follow(state);
      }

      yield* service.evaluate(Events.insert([row(4, "deleted")]));

      const final = yield* service.snapshot(Latest);
      const log = yield* service.snapshot(History);
      expect(final).toEqual([]);
      expectRows(log, [{ at: 1 }, { at: 2 }, { at: 3 }, { at: 4 }]);
      live.commit(final);
      yield* follow(live, updates);
      yield* mirror.follow(final);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: views register in any order, but not without an input or in a cycle`, () => {
    const Echo = Fn.make("Echo", {
      input: Schema.String,
      output: Schema.String,
      run: (text) => Effect.succeed(text),
    });

    const Ids = View.make("Ids", { query: Query.from(Requests).select((r) => ({ id: r.id })) });
    const Copy = View.make("Copy", { query: Query.from(Ids).select((r) => ({ id: r.id })) });

    // Reads the history of the function it calls, so its own calls would feed it.
    const Loop = View.make("Loop", {
      query: Query.from(Echo.logicalCalls).select((c) => ({ text: Echo.call(c.memoKey) })),
    });

    const register = (...views: readonly (typeof Ids | typeof Copy | typeof Loop)[]) => {
      const pipeline = Pipeline.make("Ordered", {
        inboxes: [Requests],
        functions: [Echo],
        views,
        outboxes: [],
      });

      return Effect.gen(function* () {
        const service = yield* pipeline;
        yield* service.evaluate(Requests.insert([a]));
        return yield* service.evaluate(Query.from(Copy).select((r) => ({ id: r.id })));
      }).pipe(Effect.provide(layer(pipeline)));
    };

    return Effect.gen(function* () {
      const rows = yield* register(Copy, Ids);
      expectRows(rows, [{ id: "a" }]);
      const missing = yield* Effect.flip(register(Copy));
      expect(Predicate.isTagged(missing, "EngineError")).toBe(true);
      const cyclic = yield* Effect.flip(register(Copy, Ids, Loop));
      expect(Predicate.isTagged(cyclic, "EngineError")).toBe(true);
    });
  });

  it.effect(`${name}: registration dies when a pipeline and its worker disagree`, () => {
    const text = { input: Schema.String, output: Schema.String };
    const Child = Fn.make("Child", { ...text, run: Effect.succeed });
    const Namesake = Fn.make("Child", { ...text, run: Effect.succeed });
    const Meter = Resource.make("Meter");
    const Metered = Fn.make("Metered", { ...text, resources: [Meter], run: Effect.succeed });

    const register = <const Functions extends readonly Fn.Any[]>(
      functions: Functions,
      worker: Parameters<typeof engine<never, never, "Resource/Meter">>[0],
      resources: readonly (typeof Meter)[] = [],
    ) =>
      Pipeline.make("Namespace", { functions, resources }).layer.pipe(
        Layer.provide(engine(worker)),
        Layer.provide(Meter.layer()),
        Layer.build,
        Effect.scoped,
        Effect.exit,
      );

    return Effect.gen(function* () {
      const whole = Worker.make(Child, Metered);
      const complete = yield* register([Child, Metered], whole, [Meter]);
      expect(Exit.isSuccess(complete)).toBe(true);
      // A worker can serve more than one pipeline.
      const partial = yield* register([Child], whole);
      expect(Exit.isSuccess(partial)).toBe(true);

      for (const [exit, reason] of [
        [yield* register([Child], Worker.make()), "Missing implementation"],
        [yield* register([Child], Worker.make(Namesake)), "declare Child separately"],

        [yield* register([Metered], whole), "Metered uses Meter"],
      ] as const) {
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
        expect(String(exit)).toContain(reason);
      }
    });
  });

  it.effect(`${name}: a parent stops when its pipeline leaves out the function it calls`, () => {
    const text = { input: Schema.String, output: Schema.String };
    const Child = Fn.make("Child", { ...text, run: Effect.succeed });
    const Parent = Fn.make("Parent", { ...text, run: (value) => Child(value) });
    const pipeline = Pipeline.make("Unlisted", { inboxes: [Requests], functions: [Parent] });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Requests.insert([a]));
      const query = Query.from(Requests).select((r) => ({ text: Parent.call(r.text) }));
      const error = yield* Effect.flip(service.evaluate(query));
      expect(String(error)).toContain("Unknown child function: Child");
    }).pipe(
      // The types can't compare a pipeline with a worker built separately.
      Effect.provide(pipeline.layer.pipe(Layer.provide(engine(Worker.make(Parent, Child))))),
    );
  });

  it.effect(
    `${name}: overlapping writes keep the first row per key and retry the latest matching commit`,
    () => {
      const seeded = Inbox.make("Seeded", {
        initial: [a, { ...a, text: "ignored" }],
        key: (r) => r.id,
      });

      const pipeline = Pipeline.make("Overlap", {
        inboxes: [Requests, seeded],
        functions: [],
        outboxes: [],
      });

      return Effect.gen(function* () {
        const service = yield* pipeline;

        const write = (...rows: (typeof a)[]) =>
          service.evaluate(Requests.insert(rows), { wait: false });

        const c = { id: "c", text: "third" };
        const d = { id: "d", text: "later" };
        const first = yield* write(a, { ...a, text: "ignored" });
        const second = yield* write({ ...a, text: "changed" }, b, c, { ...b, text: "ignored" });
        expect(second.id).not.toBe(first.id);
        yield* service.evaluate(Requests.insert([d]));

        const original = yield* write(a);
        const subset = yield* write(c);
        const combined = yield* write(b, a);
        expect(original.id).toBe(first.id);
        expect(subset.id).toBe(second.id);
        expect(combined.id).toBe(second.id);
        const accepted = yield* service.evaluate(Query.from(Requests).select((r) => r));
        expectRows(accepted, [a, b, c, d]);

        yield* service.evaluate(seeded.insert([{ ...a, text: "changed" }, b]));
        const initial = yield* service.evaluate(Query.from(seeded).select((r) => r));
        expectRows(initial, [a, b]);
      }).pipe(Effect.provide(layer(pipeline)));
    },
  );

  it.effect(
    `${name}: rebuilding a pipeline preserves unkeyed duplicates and shares live state`,
    () => {
      const Seeded = Inbox.make("Seeded", { initial: [a, a] });
      const seeded = Query.from(Seeded).select((r) => r);
      const received: string[] = [];
      const query = Query.from(Requests).select((r) => ({ id: r.id }));
      const Ids = View.make("Ids", { query });

      const Out = Outbox.make("Out", {
        query,
        to: ({ changes }) =>
          Effect.sync(() => {
            received.push(...changes.map((change) => change.row.id));
          }),
      });

      const members = { inboxes: [Requests, Seeded], functions: [], views: [Ids], outboxes: [Out] };
      const pipeline = Pipeline.make("Shared", members);
      const conflicting = Pipeline.make("Shared", { ...members, views: [] });

      return Effect.gen(function* () {
        const build = Layer.build(pipeline.layer).pipe(Effect.map(Context.get(pipeline)));

        yield* Effect.gen(function* () {
          const original = yield* build;
          const initial = yield* original.evaluate(seeded);
          expectRows(initial, [a, a]);
          yield* original.evaluate(Seeded.insert([b]));
        }).pipe(Effect.scoped);

        const first = yield* build;
        const second = yield* build;
        const rebuilt = yield* second.evaluate(seeded);
        expectRows(rebuilt, [a, a, b]);
        yield* first.evaluate(Requests.insert([a]));
        yield* second.evaluate(Requests.insert([b]));
        yield* first.evaluate(Requests.insert([{ id: "c", text: "hello" }]));
        const snapshot = yield* second.snapshot(Ids);
        expectRows(snapshot, [{ id: "a" }, { id: "b" }, { id: "c" }]);
        yield* delivered(first, Out);
        expect(received).toEqual(["a", "b", "c"]);

        const exit = yield* conflicting.layer.pipe(Layer.build, Effect.exit);
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(engine(Worker.from(pipeline))));
    },
  );

  it.effect(`${name}: an answer that fails a view leaves other pipelines running`, () => {
    const units = Fn.make("Units", {
      input: Schema.String,
      output: Schema.Finite,
      run: (text) => Effect.succeed(text.length),
    });

    const Prices = View.make("Prices", {
      query: Query.from(Requests).select((r) => ({
        price: Query.mul(units.call(r.text), Number.MAX_VALUE),
      })),
    });

    const Sizes = View.make("Sizes", {
      query: Query.from(Requests).select((r) => ({ size: units.call(r.text) })),
    });

    const members = { inboxes: [Requests], functions: [units], outboxes: [] };
    const Failing = Pipeline.make("Failing", { ...members, views: [Prices] });
    const Healthy = Pipeline.make("Healthy", { ...members, views: [Sizes] });

    const Live = Layer.merge(Failing.layer, Healthy.layer).pipe(
      Layer.provide(engine(Worker.make(units))),
    );

    return Effect.gen(function* () {
      const failing = yield* Failing;
      const healthy = yield* Healthy;

      const failure = yield* Effect.flip(
        failing.evaluate(Requests.insert([{ id: "", text: "hello" }])),
      );

      expect(String(failure.cause)).toMatch(/finite/);
      yield* healthy.evaluate(Requests.insert([a]));
      const snapshot = yield* healthy.snapshot(Sizes);
      expect(snapshot).toEqual([{ size: 5 }]);
    }).pipe(Effect.provide(Live));
  });

  it.effect(`${name}: a nested call reuses an answer that no installed query reads`, () => {
    let runs = 0;

    const size = Fn.make("Size", {
      input: Schema.String,
      output: Schema.Int,
      run: (text) =>
        Effect.sync(() => {
          runs++;
          return text.length;
        }),
    });

    const double = Fn.make("Double", {
      input: Schema.String,
      output: Schema.Int,
      run: (text) => Effect.map(size(text), (n) => n * 2),
    });

    const pipeline = Pipeline.make("Private", {
      inboxes: [Requests],
      functions: [size, double],
      views: [],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Requests.insert([a]));
      const child = Query.from(Requests).select((r) => ({ size: size.call(r.text) }));
      const parent = Query.from(Requests).select((r) => ({ double: double.call(r.text) }));
      const sizes = yield* service.evaluate(child);
      const doubles = yield* service.evaluate(parent);
      expect(sizes).toEqual([{ size: 5 }]);
      expect(doubles).toEqual([{ double: 10 }]);
      expect(runs).toBe(1);

      const attempts = yield* service.evaluate(
        Query.from(double.physicalCalls)
          .unnest((call) => ({ member: call.members }))
          .select(({ member }) => ({ attempt: member.attempt })),
      );

      expect(attempts).toEqual([{ attempt: 1 }, { attempt: 1 }]);
      const profile = yield* service.evaluate(Fn.profile(double));

      expect(profile).toMatchObject([
        { logicalCalls: 1, attempts: 1, retries: 0, physicalCalls: 2 },
      ]);
    }).pipe(Effect.provide(pipeline.layer.pipe(Layer.provide(engine(Worker.from(pipeline))))));
  });

  it.effect(
    `${name}: a parent can request a child that is replaying past a lost grandchild`,
    () => {
      const losing = Deferred.makeUnsafe<void>();
      const replaying = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();

      const read = Fn.make("Read", {
        input: Schema.String,
        output: Schema.String,
        timeout: "5 seconds",
        run: (text) =>
          text === "lost"
            ? Effect.andThen(Deferred.succeed(losing, undefined), Effect.never)
            : Effect.succeed(text),
      });

      let passes = 0;

      // The second pass has the first answer. It is still running when the other read times out.
      const child = Fn.make("Child", {
        input: Schema.String,
        output: Schema.String,
        run: Effect.fn("Child")(function* (text: string) {
          if (++passes === 2) {
            yield* Deferred.succeed(replaying, undefined);
            yield* Deferred.await(release);
          }

          const lines = yield* Fn.all([read(text), read("lost")]);
          return lines.join();
        }),
      });

      const parent = Fn.make("Parent", {
        input: Schema.String,
        output: Schema.String,
        run: Effect.fn("Parent")(function* (text: string) {
          return yield* child(text);
        }),
      });

      const Children = View.make("Children", {
        query: Query.from(Requests)
          .where((r) => Query.eq(r.id, "a"))
          .select((r) => ({ text: child.call(r.text) })),
      });

      const Parents = View.make("Parents", {
        query: Query.from(Requests)
          .where((r) => Query.eq(r.id, "b"))
          .select((r) => ({ text: parent.call(r.text) })),
      });

      const pipeline = Pipeline.make("Replaying", {
        inboxes: [Requests],
        functions: [read, child, parent],
        views: [Children, Parents],
        outboxes: [],
      });

      return Effect.gen(function* () {
        const service = yield* pipeline;

        const until = (fn: typeof read | typeof child | typeof parent, status: string) =>
          service
            .evaluate(Query.from(fn.logicalCalls).select((r) => ({ status: r.status })))
            .pipe(Effect.repeat({ until: (rows) => rows.some((r) => r.status._tag === status) }));

        const first = yield* service.evaluate(Requests.insert([a]), { wait: false });
        yield* Deferred.await(replaying);
        yield* Deferred.await(losing);
        yield* TestClock.adjust("5 seconds");
        yield* until(read, "Indeterminate");

        const second = yield* service.evaluate(Requests.insert([b]), { wait: false });
        yield* until(parent, "Suspended");
        const running = yield* until(child, "Running");
        expect(running).toHaveLength(1);

        yield* Deferred.succeed(release, undefined);
        yield* first;
        yield* second;
        yield* until(child, "Indeterminate");
        yield* until(parent, "Indeterminate");
      }).pipe(Effect.provide(layer(pipeline)));
    },
  );

  it.effect(`${name}: pipelines share a resource budget but isolate keyed rows and answers`, () => {
    const account = Resource.make("ModelAccount", {
      request: Schema.Struct({ document: Schema.String }),
      usage: Schema.Struct({ pages: Schema.Int }),
    });

    const other = Resource.make("OtherAccount");

    const options = {
      input: Schema.String,
      output: Schema.Finite,
      run: () => Clock.currentTimeMillis,
    };

    const classify = Fn.make("Classify", {
      ...options,
      resources: (document) => [account.request({ document })],
      run: () => Effect.andThen(account.recordUsage({ pages: 3 }), Clock.currentTimeMillis),
    });

    const embed = Fn.make("Embed", { ...options, resources: [other] });

    const members = {
      inboxes: [Requests],
      functions: [classify, embed],
      resources: [account, other],
    };

    const East = Pipeline.make("East", members);
    const West = Pipeline.make("West", members);
    const Staging = Pipeline.make("Staging", members);
    const limit = Resource.maxRequests(1, "1 second");
    const worker = Worker.make(classify, embed);

    const Live = Layer.merge(
      Layer.merge(East.layer, West.layer).pipe(Layer.provide(engine(worker))),
      Staging.layer.pipe(Layer.provide(engine(worker))),
    ).pipe(Layer.provide([account.layer(limit), other.layer(limit)]));

    const requests = Query.from(Requests).select((r) => r);
    const query = Query.from(Requests).select((r) => ({ at: classify.call(r.id) }));

    return Effect.gen(function* () {
      const east = yield* East;
      const west = yield* West;
      const staging = yield* Staging;
      const westRow = { ...a, text: "west" };
      yield* east.evaluate(Requests.insert([a]));
      yield* west.evaluate(Requests.insert([westRow]));
      yield* staging.evaluate(Requests.insert([a]));
      const eastRows = yield* east.evaluate(requests);
      const westRows = yield* west.evaluate(requests);
      expect(eastRows).toEqual([a]);
      expect(westRows).toEqual([westRow]);
      const start = yield* Clock.currentTimeMillis;
      const first = yield* east.evaluate(query);
      const waiting = yield* Effect.forkChild(west.evaluate(query));
      const otherDeployment = yield* staging.evaluate(query);
      const independent = Query.from(Requests).select((r) => ({ at: embed.call(r.text) }));
      const otherResource = yield* west.evaluate(independent);
      expect(first).toEqual([{ at: start }]);
      expect(otherDeployment).toEqual(first);
      expect(otherResource).toEqual(first);
      yield* TestClock.adjust(999);
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      const second = yield* Fiber.join(waiting);
      const reused = yield* east.evaluate(query);
      expect(second).toEqual([{ at: start + 1000 }]);
      expect(reused).toEqual(first);

      const history = Query.from(account.physicalCalls).select((call) => call);
      const eastCalls = yield* east.evaluate(history);
      const westCalls = yield* west.evaluate(history);

      expect(eastCalls).toMatchObject([
        {
          functionId: "Classify",
          status: { _tag: "Completed" },
          members: [{ attempt: 1, request: { document: a.id } }],
          usage: [{ pages: 3 }],
        },
      ]);

      expect(westCalls).toHaveLength(1);
      expect(westCalls[0]!.physicalCallId).not.toEqual(eastCalls[0]!.physicalCallId);
    }).pipe(Effect.provide(Live));
  });

  it.effect(`${name}: a queued call runs only while something needs it`, () => {
    const slot = Resource.make("Slot");
    const release = Deferred.makeUnsafe<void>();
    const runs: string[] = [];

    const Slow = Fn.make("Slow", {
      input: Schema.String,
      output: Schema.String,
      resources: [slot],
      run: (value) =>
        Effect.suspend(() => {
          runs.push(value);
          return Effect.as(Deferred.await(release), value);
        }),
    });

    const Results = View.make("Results", {
      query: current.select((r) => ({ value: Slow.call(r.value) })),
    });

    const pipeline = Pipeline.make("Skipping", {
      inboxes: [Events],
      functions: [Slow],
      resources: [slot],
      views: [Results],
      outboxes: [],
    });

    const Live = layer(pipeline).pipe(Layer.provide(slot.layer(Resource.maxConcurrency(1))));

    const statuses = Query.from(Slow.logicalCalls).select((c) => ({
      value: c.input,
      status: c.status._tag,
    }));

    return Effect.gen(function* () {
      const service = yield* pipeline;
      const rows = [row(1, "busy", "a")];
      yield* service.evaluate(Events.insert(rows), { wait: false }).pipe(Effect.asVoid);
      yield* TestClock.adjust(0);

      // The only slot is taken, so these two wait. One loses its row before it starts.
      const batch = [row(1, "dropped", "b"), row(1, "read", "c")];
      const accepted = yield* service.evaluate(Events.insert(batch), { wait: false });
      const gone = [row(2, "deleted", "b"), row(2, "deleted", "c")];
      yield* service.evaluate(Events.insert(gone), { wait: false }).pipe(Effect.asVoid);

      // A finite query needs its calls even though no view does.
      const read = yield* service.evaluate(
        Query.from(Events)
          .where((r) => Query.eq(r.value, "read"))
          .select((r) => ({ value: Slow.call(r.value) })),
        { wait: false },
      );

      yield* Deferred.succeed(release, undefined);
      yield* accepted;
      const found = yield* read;
      expect(found).toEqual([{ value: "read" }]);
      expect(runs).toEqual(["busy", "read"]);
      const skipped = yield* service.evaluate(statuses);

      expectRows(skipped, [
        { value: "busy", status: "Succeeded" },
        { value: "dropped", status: "Queued" },
        { value: "read", status: "Succeeded" },
      ]);

      const profile = yield* service.evaluate(Fn.profile(Slow));
      expect(profile).toMatchObject([{ logicalCalls: 3, succeeded: 2, failed: 0, other: 1 }]);
      yield* service.evaluate(Events.insert([row(3, "dropped", "b")]));
      expect(runs).toEqual(["busy", "read", "dropped"]);
      const snapshot = yield* service.snapshot(Results);
      expectRows(snapshot, [{ value: "busy" }, { value: "dropped" }]);
    }).pipe(Effect.provide(Live));
  });

  it.effect(`${name}: records with the same entries are equal in any key order`, () => {
    const Labels = Schema.Record(Schema.String, Schema.Int);
    const rows = Inbox.make("Rows", { schema: Schema.Struct({ labels: Labels }) });
    let runs = 0;

    const total = Fn.make("Total", {
      input: Labels,
      output: Schema.Int,
      run: (labels) =>
        Effect.sync(() => {
          runs++;
          return Object.values(labels).reduce((sum, n) => sum + n, 0);
        }),
    });

    const pipeline = Pipeline.make("KeyOrder", { inboxes: [rows], functions: [total] });

    return Effect.gen(function* () {
      const service = yield* pipeline;

      yield* service.evaluate(
        rows.insert([{ labels: { a: 1, b: 2, c: 3 } }, { labels: { c: 3, a: 1, b: 2 } }]),
      );

      const unique = yield* service.evaluate(
        Query.from(rows)
          .select((r) => ({ labels: r.labels }))
          .distinct(),
      );

      expect(unique).toEqual([{ labels: { a: 1, b: 2, c: 3 } }]);

      const totals = yield* service.evaluate(
        Query.from(rows).select((r) => ({ total: total.call(r.labels) })),
      );

      expect(totals).toEqual([{ total: 6 }, { total: 6 }]);
      expect(runs).toBe(1);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: identical projections in different functions never share work`, () => {
    const options = { input: Requests.schema, output: Schema.String, key: [] } as const;
    const calls: string[] = [];

    const side = <N extends string>(id: N) =>
      Fn.make(id, {
        ...options,
        run: () =>
          Effect.sync(() => {
            calls.push(id);
            return id;
          }),
      });

    const Left = side("left");
    const Right = side("right");

    const query = Query.from(Requests).select((r) => ({
      left: Left.call(r),
      right: Right.call(r),
    }));

    const Pairs = View.make("Pairs", { query });

    const pipeline = Pipeline.make("Pair", {
      inboxes: [Requests],
      functions: [Left, Right],
      views: [Pairs],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const engine = yield* pipeline;
      yield* engine.evaluate(Requests.insert([a, b]));

      yield* engine.evaluate(Requests.insert([{ id: "c", text: "other" }]));

      const snapshot = yield* engine.snapshot(Pairs);
      expect(snapshot).toEqual(Array(3).fill({ left: "left", right: "right" }));
      expect(calls.toSorted()).toEqual(["left", "right"]);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: deleting the last consumer preserves the answer for returning demand`, () => {
    let runs = 0;

    const Score = Fn.make("Score", {
      input: Events.schema,
      output: Schema.Finite,
      key: ["value"],
      run: () => Effect.sync(() => ++runs),
    });

    const query = current.select((r) => ({ id: r.id, score: Score.call(r) }));

    const Scores = View.make("Scores", { query });

    const pipeline = Pipeline.make("Scoring", {
      inboxes: [Events],
      functions: [Score],
      views: [Scores],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const engine = yield* pipeline;
      const events = [row(1, "hello"), row(1, "hello", "b")];
      yield* engine.evaluate(Events.insert(events));
      const start = yield* engine.snapshot(Scores);

      expectRows(start, [
        { id: "a", score: 1 },
        { id: "b", score: 1 },
      ]);

      const live = replica<(typeof start)[number]>();
      const updates = yield* subscribed(engine.subscribe(Scores));
      live.commit(start);
      yield* follow(live, updates);
      yield* engine.evaluate(Events.insert([row(2, "deleted")]));

      const removed = yield* engine.snapshot(Scores);
      expect(removed).toEqual([{ id: "b", score: 1 }]);
      live.commit(removed);
      yield* follow(live, updates);

      yield* engine.evaluate(Events.insert([row(2, "deleted", "b")]));

      const empty = yield* engine.snapshot(Scores);
      expect(empty).toEqual([]);
      expect(runs).toBe(1);

      yield* engine.evaluate(Events.insert([row(3, "hello")]));

      const again = yield* engine.snapshot(Scores);
      expect(again).toEqual([{ id: "a", score: 1 }]);
      const history = yield* engine.evaluate(Query.from(Score.logicalCalls).select((c) => c));
      expect(history).toHaveLength(1);
    }).pipe(Effect.provide(layer(pipeline)));
  });
}

/** Rebuild the engine over the same storage. */
export function durability<R, E, SE>(
  name: string,
  engine: PipelineLayer<R, E>,
  storage: Layer.Layer<R, SE>,
) {
  it.effect(
    `${name}: record keys, evaluations, outcomes and acknowledged deliveries survive reopening`,
    () => {
      let runs = 0;

      const score = Fn.make("Score", {
        input: Schema.String,
        output: Schema.Int,
        run: () => Effect.sync(() => ++runs),
      });

      const query = Query.from(Requests).select((r) => ({ id: r.id, score: score.call(r.text) }));
      const scores = View.make("Scores", { query });
      const deliveries: string[] = [];

      const mirror = Outbox.make("Mirror", {
        query,
        to: ({ deliveryId }) =>
          Effect.sync(() => {
            deliveries.push(deliveryId);
          }),
      });

      const pipeline = Pipeline.make("Reopen", {
        inboxes: [Requests],
        functions: [score],
        views: [scores],
        outboxes: [mirror],
      });

      const live = engine(pipeline);
      return Effect.gen(function* () {
        const original = yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const first = yield* service.evaluate(Requests.insert([a]), { wait: false });
          yield* first;
          yield* delivered(service, mirror);
          expect(deliveries).toHaveLength(1);
          return first.id;
        }).pipe(Effect.provide(live));

        yield* Effect.gen(function* () {
          const service = yield* pipeline;

          const retry = yield* service.evaluate(Requests.insert([{ ...a, text: "changed" }]), {
            wait: false,
          });

          yield* retry;
          expect(retry.id).toBe(original);
          const reopened = yield* service.snapshot(scores);
          expect(reopened).toEqual([{ id: "a", score: 1 }]);
          expect(deliveries).toHaveLength(1);
          yield* service.evaluate(Requests.insert([a, b]));
          const updated = yield* service.snapshot(scores);

          expectRows(updated, [
            { id: "a", score: 1 },
            { id: "b", score: 1 },
          ]);

          expect(runs).toBe(1);
          yield* delivered(service, mirror);
          expect(new Set(deliveries).size).toBe(2);
        }).pipe(Effect.provide(live));
      }).pipe(Effect.provide(storage));
    },
  );
}
