import { expect, it } from "@effect/vitest";
import {
  Execution,
  Fn,
  Inbox,
  Outbox,
  Pipeline,
  Query,
  View,
  Worker,
  asc,
  count,
  desc,
  distinct,
  eq,
  gt,
  isFailure,
  isSome,
  or,
} from "@tractorbeam/sdk";
import type { Frame, PipelineEngine } from "@tractorbeam/sdk/PipelineEngine";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { Engine as PipelineLayer } from "./internal/properties.ts";
import { apply, encode as canonical } from "./internal/rows.ts";

export { properties } from "./internal/properties.ts";

/**
 * Builds an engine the way `layerMemory` does, with every backend service
 * provided: from a pipeline with its handlers, or from a worker to provide
 * to pipeline declarations.
 */
export interface Engine<Error> extends PipelineLayer<never, Error> {
  <R extends Rpc.Any, E, Services>(
    worker: Worker.Worker<R, E, Services>,
  ): Layer.Layer<PipelineEngine, Error | E, Services>;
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

// Waits until the frames reach the last committed state. Frames may arrive
// in any grouping, so callers commit each state they want to observe.
const follow = <A, E>(view: Replica<A>, frames: Stream.Stream<Frame<A>, E>) =>
  view.current()
    ? Effect.void
    : frames.pipe(
        Stream.takeUntil((frame) => view.apply(frame.changes)),
        Stream.runDrain,
        Effect.tap(() => Effect.sync(() => expect(view.current()).toBe(true))),
      );

// A destination deduplicates deliveries by ID, which must keep their payload.
function destination<A>() {
  const queue = Effect.runSync(Queue.unbounded<readonly Query.Change<A>[]>());
  const delivered = new Map<string, readonly Query.Change<A>[]>();
  const view = replica<A>();

  return {
    to: (batch: { readonly deliveryId: string; readonly changes: readonly Query.Change<A>[] }) =>
      Effect.suspend(() => {
        const previous = delivered.get(batch.deliveryId);

        if (previous) {
          expect(batch.changes).toEqual(previous);
          return Effect.void;
        }

        delivered.set(batch.deliveryId, batch.changes);
        return Queue.offer(queue, batch.changes);
      }),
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
  .latestBy(
    (r) => r.id,
    (r) => r.at,
  )
  .where((r) => eq(r.deleted, false));

/**
 * Registers example-based contract tests for an engine. Each test builds a
 * fresh engine. The examples check observable results, identities and
 * outcomes, never batch composition, frame grouping or row order.
 */
export function suite<E>(name: string, layer: Engine<E>) {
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
        .where((r) => or(gt(r.item.score, 5), eq(r.item.name, "b")))
        .groupBy((r) => ({ name: r.item.name }))
        .aggregate((r) => ({ occurrences: count(), traces: count(distinct(r.id)) }));

      const ranked = Query.from(totals).orderBy((r) => [desc(r.traces), asc(r.name)]);
      const leader = ranked.limit(1).select((r) => r);
      const board = destination<{ name: string; occurrences: number; traces: number }>();

      const Board = Outbox.make("Board", { query: leader.materialize(), to: board.to });

      const pipeline = Pipeline.make("Leaderboard", {
        inboxes: [findings],
        functions: [],
        outboxes: [Board],
      });

      return Effect.gen(function* () {
        const service = yield* pipeline;
        const high = { name: "a", score: 6 };
        const low = { name: "b", score: 0 };

        yield* service.append(findings, "first", [
          { id: "1", items: [low, high, high, { name: "0", score: 5 }] },
          { id: "2", items: [] },
        ]);

        const previous = { name: "a", occurrences: 2, traces: 1 };
        const first = yield* service.collect(leader);
        expect(first).toEqual([previous]);
        yield* board.follow(first);

        const ambiguous = Query.from(totals)
          .orderBy((r) => [desc(r.traces)])
          .limit(1)
          .select((r) => r);

        const failure = yield* Effect.flip(service.collect(ambiguous));
        expect(failure._tag).toBe("EngineError");

        yield* service.append(findings, "next", [{ id: "3", items: [low] }]);
        const second = yield* service.collect(leader);
        expect(second).toEqual([{ name: "b", occurrences: 2, traces: 2 }]);
        yield* board.follow(second);

        const empty = yield* service.collect(ranked.limit(0).select((r) => r));
        expect(empty).toEqual([]);
        expect(() => ranked.limit(-1)).toThrow(RangeError);
      }).pipe(Effect.provide(layer(pipeline)));
    },
  );

  it.effect(`${name}: only failed calls retry, no sooner than their capped delays`, () => {
    const seen: { text: string; at: number; execution: Execution["Service"] }[] = [];

    const score = Fn.make("Score", {
      input: Schema.String,
      output: Schema.Int,
      error: Schema.Literal("busy"),
      retry: { maxAttempts: 4, initialDelay: 10, multiplier: 3, maxDelay: 25 },
      run: (text) =>
        Effect.gen(function* () {
          const execution = yield* Execution;
          const at = yield* Clock.currentTimeMillis;
          seen.push({ text, at, execution });

          if (text === "blocked" || (text === "slow" && execution.attempts[0].attempt < 4)) {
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

      yield* service.append(Requests, "1", [
        a,
        { ...b, text: "slow" },
        { id: "c", text: "blocked" },
      ]);

      const reading = yield* service.collect(query).pipe(Effect.forkChild);
      yield* TestClock.adjust(120);
      const rows = yield* Fiber.join(reading);
      expectRows(rows, [{ size: 5 }, { size: 4 }]);
      const slow = seen.filter((s) => s.text === "slow");
      expect(slow.map((s) => s.execution.attempts[0].attempt)).toEqual([1, 2, 3, 4]);

      for (const [i, delay] of [10, 25, 25].entries()) {
        expect(slow[i + 1]!.at - slow[i]!.at).toBeGreaterThanOrEqual(delay);
      }

      expect(new Set(slow.map((s) => s.execution.attempts[0].logicalCallId)).size).toBe(1);
      expect(new Set(slow.map((s) => s.execution.physicalCallId)).size).toBe(4);
      // The typed failure is a durable outcome, so a later read reuses it.
      yield* service.collect(query);
      expect(seen.filter((s) => s.text === "blocked")).toHaveLength(4);
      expect(seen.filter((s) => s.text === "hello")).toHaveLength(1);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(
    `${name}: exhausted timeouts leave an indeterminate call without a typed failure`,
    () => {
      const attempts: number[] = [];

      const score = Fn.make("Score", {
        input: Schema.String,
        output: Schema.Int,
        timeout: 50,
        retry: { maxAttempts: 2 },
        run: () =>
          Effect.gen(function* () {
            const execution = yield* Execution;
            attempts.push(execution.attempts[0].attempt);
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
        yield* service.append(Requests, "1", [a]);
        const reading = yield* service.collect(query).pipe(Effect.forkChild);
        yield* TestClock.adjust(99);
        expect(reading.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
        const first = yield* Fiber.join(reading);
        const next = yield* service.collect(query);
        expect(first).toEqual([]);
        expect(next).toEqual([]);
        const calls = yield* service.collect(Query.from(score.logicalCalls).select((c) => c));
        expect(calls).toMatchObject([{ status: "indeterminate", outcome: Option.none() }]);
        expect(attempts).toEqual([1, 2]);
      }).pipe(Effect.provide(layer(pipeline)));
    },
  );

  it.effect(`${name}: a mixed batch retries only failed calls and exposes every attempt`, () => {
    const batches: string[][] = [];

    const score = Fn.make("Score", {
      input: Schema.String,
      output: Schema.Int,
      error: Schema.String,
      retry: { maxAttempts: 2 },
      batch: { maxSize: 3, maxWait: 0 },
      run: (inputs) =>
        Effect.map(Execution, ({ attempts }) => {
          batches.push([...inputs]);
          return inputs.map((text, i) =>
            text === "bad" || (text === "slow" && attempts[i]!.attempt === 1)
              ? Result.fail("busy")
              : Result.succeed(text.length),
          );
        }),
    });

    const failed = View.make("Failed", {
      query: Query.from(score.logicalCalls)
        .where((c) => isSome(c.outcome))
        .where((c) => isFailure(c.outcome.value))
        .select((c) => ({ key: c.memoKey, error: c.outcome.value.failure })),
    });

    const sizes = View.make("Sizes", {
      query: Query.from(Requests).select((r) => ({ size: score.call(r.text) })),
    });

    const pipeline = Pipeline.make("Mixed", {
      inboxes: [Requests],
      functions: [score],
      views: [failed, sizes],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;

      yield* service.append(Requests, "1", [
        a,
        { ...b, text: "slow" },
        { id: "c", text: "bad" },
        { id: "d", text: "bad" },
      ]);

      const snapshot = yield* service.snapshot(sizes.query);
      expectRows(snapshot.rows, [{ size: 5 }, { size: 4 }]);

      const missing = Query.from(Requests)
        .join(failed, (r, c) => eq(score.memoKey(r.text), c.key))
        .select(({ left, right }) => ({ id: left.id, error: right.error }));

      const failures = yield* service.collect(missing);

      expectRows(failures, [
        { id: "c", error: "busy" },
        { id: "d", error: "busy" },
      ]);

      const physical = yield* service.collect(Query.from(score.physicalCalls).select((c) => c));
      const attempts = yield* service.collect(Query.from(score.attempts).select((c) => c));
      expect(physical).toHaveLength(batches.length);

      expect(new Set(attempts.map((c) => c.physicalCallId))).toEqual(
        new Set(physical.map((c) => c.physicalCallId)),
      );

      // Three logical calls; the two "bad" rows share one key.
      expect(new Set(attempts.map((c) => c.logicalCallId)).size).toBe(3);
      expect(attempts.map((c) => c.attempt).toSorted()).toEqual([1, 1, 1, 2, 2]);
      expect(batches.flat().toSorted()).toEqual(["bad", "bad", "hello", "slow", "slow"]);
      expect(batches.every((batch) => batch.length <= 3)).toBe(true);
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
      yield* service.append(Requests, "1", [a, b]);
      const result = yield* service.collect(query);
      expect(result).toEqual([{ size: 10 }]);
      expect(seen).toEqual([10]);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: nested joins resolve both inputs and preserve row multiplicity`, () => {
    const history = View.make("History", {
      query: Query.from(Events).select((e) => ({ id: e.id, cost: e.at })),
    });

    const joined = Query.from(Requests)
      .leftJoin(history, (r, h) => eq(r.id, h.id))
      .select(({ left, right }) => ({ request: left.id, cost: right.cost }));

    const summary = Query.from(joined).aggregate((j) => ({
      rows: Query.count(),
      matched: Query.count(j.cost),
      prices: Query.count(Query.distinct(j.cost)),
      total: Query.sum(j.cost),
      unique: Query.sum(Query.distinct(j.cost)),
    }));

    const pipeline = Pipeline.make("Join", {
      inboxes: [Requests, Events],
      views: [View.make("Summary", { query: summary }), history],
      functions: [],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.append(Requests, "1", [a, b]);
      const empty = yield* service.snapshot(summary);
      expect(empty.rows).toEqual([{ rows: 2, matched: 0, prices: 0, total: null, unique: null }]);
      yield* service.append(Events, "2", [row(3, "x"), row(3, "y"), row(8, "z", "c")]);
      const result = yield* service.snapshot(summary);
      expect(result.rows).toEqual([{ rows: 3, matched: 2, prices: 1, total: 6, unique: 3 }]);

      const unique = yield* service.collect(
        Query.from(joined)
          .select((j) => ({ cost: j.cost }))
          .distinct(),
      );

      expectRows(unique, [{ cost: 3 }, { cost: null }]);

      const matches = yield* service.collect(
        Query.from(Requests)
          .join(history, (r, h) => eq(r.id, h.id))
          .select(({ right }) => ({ cost: right.cost })),
      );

      expect(matches).toEqual([{ cost: 3 }, { cost: 3 }]);

      const present = yield* service.collect(
        Query.from(Requests)
          .semiJoin(history, (r, h) => eq(r.id, h.id))
          .select((r) => ({ id: r.id })),
      );

      const missing = yield* service.collect(
        Query.from(Requests)
          .antiJoin(history, (r, h) => eq(r.id, h.id))
          .select((r) => ({ id: r.id })),
      );

      expect(present).toEqual([{ id: "a" }]);
      expect(missing).toEqual([{ id: "b" }]);

      const pairs = yield* service.collect(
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
      paid: Query.when(e.deleted, 0).otherwise(Query.mul(e.at, 2)),
    }));

    const running = Query.from(usage).select((u) => ({
      id: u.id,
      at: u.at,
      spent: Query.sum(u.paid).over({ partitionBy: u.id, orderBy: u.at }),
    }));

    const debt = Query.from(running)
      .where((u) => gt(u.at, 1))
      .select((u) => ({
        id: u.id,
        debt: Query.greatest(Query.sub(Query.coalesce(u.spent, 0), u.at), 0),
      }));

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.append(Events, "1", [row(3, "x"), row(3, "deleted", "b"), row(1, "y")]);
      const result = yield* service.collect(debt);

      expectRows(result, [
        { id: "a", debt: 5 },
        { id: "b", debt: 0 },
      ]);

      // A tie within a partition has no defined running total.
      yield* service.append(Events, "2", [row(3, "tie")]);
      const failed = yield* Effect.flip(service.collect(debt));
      expect(failed._tag).toBe("EngineError");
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

    const pipeline = Pipeline.make("Aggregate", {
      inboxes: [Events],
      functions: [],
      views: [View.make("Totals", { query: totals })],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      const empty = yield* service.collect(summary);
      expect(empty).toEqual([{ copies: 0, ids: 0, total: null, first: null, last: null }]);
      const grouped = yield* service.collect(totals);
      expect(grouped).toEqual([]);
      yield* service.append(Events, "1", [row(2, "x"), row(5, "x", "b"), row(1, "y", "c")]);
      const before = yield* service.snapshot(totals);

      expectRows(before.rows, [
        { label: "x", copies: 2, total: 7, first: 2, last: 5 },
        { label: "y", copies: 1, total: 1, first: 1, last: 1 },
      ]);

      yield* service.append(Events, "2", [row(6, "y"), row(7, "deleted", "b")]);
      const after = yield* service.snapshot(totals);
      expect(after.rows).toEqual([{ label: "y", copies: 2, total: 7, first: 1, last: 6 }]);
      const all = yield* service.collect(summary);
      expect(all).toEqual([{ copies: 5, ids: 3, total: 21, first: 1, last: 7 }]);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: one-shot queries share demand without publishing results`, () => {
    const calls: string[] = [];

    const label = (id: string, memo: boolean) =>
      Fn.make(id, {
        input: Schema.String,
        output: Schema.String,
        memo,
        run: (text) =>
          Effect.sync(() => {
            calls.push(id);
            return text.toUpperCase();
          }),
      });

    const Cached = label("Cached", true);
    const Fresh = label("Fresh", false);
    const texts = Query.from(Requests).select((r) => ({ text: r.text }));
    const Texts = View.make("Texts", { query: texts });

    const query = Query.from(Texts).select((r) => ({
      cached: Cached.call(r.text),
      fresh: Fresh.call(r.text),
    }));

    const mirror = destination<{ text: string }>();
    const Mirror = Outbox.make("Mirror", { query: texts.stream(), to: mirror.to });

    const pipeline = Pipeline.make("AdHoc", {
      inboxes: [Requests],
      functions: [Cached, Fresh],
      views: [Texts],
      outboxes: [Mirror],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.append(Requests, "1", [a, b]);
      const before = yield* service.snapshot(texts);
      yield* mirror.follow(before.rows);
      expect(calls).toEqual([]);
      const result = { cached: "HELLO", fresh: "HELLO" };
      const first = yield* service.collect(query);
      const second = yield* service.collect(query);
      expect(first).toEqual([result, result]);
      expect(second).toEqual([result, result]);

      const direct = yield* service.collect(
        Query.from(Requests).select((r) => ({ value: Cached.call(r.text) })),
      );

      expect(direct).toEqual([{ value: "HELLO" }, { value: "HELLO" }]);

      // Concurrent demand shares a call. Only a memoized outcome outlives it.
      expect(calls.toSorted()).toEqual(["Cached", "Fresh", "Fresh"]);
      const after = yield* service.snapshot(texts);
      expect(after.rows).toEqual(before.rows);
      const unpublished = yield* Effect.flip(service.snapshot(query));
      const unknown = yield* Effect.flip(service.collect(current.select((r) => ({ id: r.id }))));
      expect(unpublished._tag).toBe("EngineError");
      expect(unknown._tag).toBe("EngineError");
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: append-only history drives replacements and deletions atomically`, () => {
    const history = Query.from(Events).select((e) => ({ at: e.at }));
    const latest = current.select((e) => ({ value: e.value }));
    const mirror = destination<{ value: string }>();
    const Mirror = Outbox.make("Mirror", { query: latest.materialize(), to: mirror.to });

    const pipeline = Pipeline.make("CDC", {
      inboxes: [Events],
      functions: [],
      views: [View.make("History", { query: history })],
      outboxes: [Mirror],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      const empty = yield* service.snapshot(latest);
      const resumed = replica(empty.rows);

      // "late" arrives after "published" but sorts before it.
      for (const [id, at, value] of [
        ["1", 1, "draft"],
        ["3", 3, "published"],
        ["2", 2, "late"],
      ] as const) {
        yield* service.append(Events, id, [row(at, value)]);
        const state = yield* service.snapshot(latest);
        resumed.commit(state.rows);
        yield* mirror.follow(state.rows);
      }

      yield* follow(resumed, service.subscribe(latest, empty.frontier));
      yield* service.append(Events, "4", [row(4, "deleted")]);
      const final = yield* service.snapshot(latest);
      const log = yield* service.snapshot(history);
      expect(final.rows).toEqual([]);
      expect(log.rows).toHaveLength(4);
      yield* mirror.follow(final.rows);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  it.effect(`${name}: registration dies on missing workers even for unreferenced functions`, () => {
    const Unused = Fn.make("Unused", { input: Schema.String, output: Schema.String });
    const pipeline = Pipeline.make("Namespace", { inboxes: [], functions: [Unused], outboxes: [] });

    return Effect.gen(function* () {
      const exit = yield* pipeline.layer.pipe(Layer.build, Effect.exit);
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    }).pipe(Effect.provide(layer(Worker.make())));
  });

  it.effect(`${name}: named pipelines on one engine isolate inbox rows and receipts`, () => {
    const members = { inboxes: [Requests], functions: [], outboxes: [] };
    const East = Pipeline.make("East", members);
    const West = Pipeline.make("West", members);
    const Live = Layer.merge(East.layer, West.layer).pipe(Layer.provide(layer(Worker.make())));
    const ids = Query.from(Requests).select((r) => ({ id: r.id }));

    return Effect.gen(function* () {
      const east = yield* East;
      const west = yield* West;
      yield* east.append(Requests, "one", [a]);
      yield* west.append(Requests, "one", [b]);
      const eastRows = yield* east.collect(ids);
      const westRows = yield* west.collect(ids);
      expect(eastRows).toEqual([{ id: "a" }]);
      expect(westRows).toEqual([{ id: "b" }]);
    }).pipe(Effect.provide(Live));
  });

  it.effect(`${name}: identical projections in different functions never share work`, () => {
    const options = { input: Requests.schema, output: Schema.String, key: [] } as const;
    const calls: string[] = [];

    const Left = Fn.make("Left", {
      ...options,
      run: () =>
        Effect.sync(() => {
          calls.push("left");
          return "left";
        }),
    });

    const Right = Fn.make("Right", {
      ...options,
      run: () =>
        Effect.sync(() => {
          calls.push("right");
          return "right";
        }),
    });

    const query = Query.from(Requests).select((r) => ({
      left: Left.call(r),
      right: Right.call(r),
    }));

    const pipeline = Pipeline.make("Pair", {
      inboxes: [Requests],
      functions: [Left, Right],
      views: [View.make("Pairs", { query })],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const engine = yield* pipeline;
      yield* engine.append(Requests, "1", [a, b]);
      yield* engine.append(Requests, "2", [{ id: "c", text: "other" }]);
      const snapshot = yield* engine.snapshot(query);
      expect(snapshot.rows).toEqual(Array(3).fill({ left: "left", right: "right" }));
      expect(calls.toSorted()).toEqual(["left", "right"]);
    }).pipe(Effect.provide(layer(pipeline)));
  });

  for (const memo of [true, false]) {
    it.effect(
      `${name}: shared demand retires after the last deletion according to memo=${memo}`,
      () => {
        let runs = 0;

        const Score = Fn.make("Score", {
          input: Events.schema,
          output: Schema.Finite,
          key: ["value"],
          memo,
          run: () => Effect.sync(() => ++runs),
        });

        const query = current.select((r) => ({ id: r.id, score: Score.call(r) }));

        const pipeline = Pipeline.make("Scoring", {
          inboxes: [Events],
          functions: [Score],
          views: [View.make("Scores", { query })],
          outboxes: [],
        });

        return Effect.gen(function* () {
          const engine = yield* pipeline;
          const events = [row(1, "hello"), row(1, "hello", "b")];
          yield* engine.append(Events, "1", events);
          yield* engine.append(Events, "1", events);
          const start = yield* engine.snapshot(query);

          expectRows(start.rows, [
            { id: "a", score: 1 },
            { id: "b", score: 1 },
          ]);

          yield* engine.append(Events, "2", [row(2, "deleted")]);
          const resumed = replica(start.rows);
          const removed = yield* engine.snapshot(query);
          expect(removed.rows).toEqual([{ id: "b", score: 1 }]);
          resumed.commit(removed.rows);
          yield* follow(resumed, engine.subscribe(query, start.frontier));
          yield* engine.append(Events, "3", [row(2, "deleted", "b")]);
          const empty = yield* engine.snapshot(query);
          expect(empty.rows).toEqual([]);
          expect(runs).toBe(1);
          yield* engine.append(Events, "4", [row(3, "hello")]);
          const again = yield* engine.snapshot(query);
          expect(again.rows).toEqual([{ id: "a", score: memo ? 1 : 2 }]);
          const history = yield* engine.collect(Query.from(Score.logicalCalls).select((c) => c));
          expect(history.filter((c) => c.isEligibleMemoTarget)).toHaveLength(1);
          expect(history).toHaveLength(memo ? 1 : 2);
          const wrong = yield* engine.subscribe(query, "bad").pipe(Stream.runDrain, Effect.flip);
          expect(wrong._tag).toBe("InvalidFrontier");
        }).pipe(Effect.provide(layer(pipeline)));
      },
    );
  }
}
