import { expect, it } from "@effect/vitest";
import { Fn, Inbox, Outbox, Pipeline, Query, View } from "@tractorbeam/pipelines";
import * as Arbitrary from "effect/Arbitrary";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { delivered } from "./delivered.ts";
import {
  between,
  choices,
  data,
  doubling,
  generate,
  insertRight,
  L,
  normalize,
  R,
  splitBatches,
  sqlite,
} from "./generatedQueries.ts";
import type { Engine } from "./properties.ts";
import { apply, encode, multiset } from "./rows.ts";

const numbers = Inbox.make("Numbers", { initial: [{ n: 1 }] });
const flags = Arbitrary.array(Arbitrary.schema(Schema.Boolean), { maxLength: 12 });

/**
 * Checks LocalPipelineEngine's concurrent dispatch, delivery policy and
 * subscriptions, and reopens its storage during a run.
 */
export function properties<E, R, SE>(
  name: string,
  engine: Engine<R, E>,
  storage: Layer.Layer<R, SE>,
) {
  const durable = Effect.provide(storage);

  it.effect.each([
    { failures: 1, reverse: false },
    { failures: 3, reverse: true },
  ])(
    `${name}: a retry reaches a healthy destination while a peer and another destination wait (failures: $failures, reverse: $reverse)`,
    ({ failures, reverse }) =>
      Effect.gen(function* () {
        const source = Inbox.make("Jobs", { schema: Schema.Struct({ id: Schema.Int }) });
        const release = yield* Deferred.make<void>();
        const healthy = yield* Deferred.make<number>();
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
            Effect.suspend(() => {
              deliveries.push(deliveryId);
              return deliveries.length === 1 ? Effect.fail("offline") : Effect.void;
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

          const evaluation = yield* service.evaluate(
            source.insert((reverse ? [2, 1] : [1, 2]).map((id) => ({ id }))),
            { wait: false },
          );

          const waiting = yield* Effect.forkChild(evaluation);
          const first = yield* Deferred.await(healthy);
          expect(first).toBe(2);
          expect(calls).toBe(failures + 1);

          yield* TestClock.adjust("1 second").pipe(
            Effect.repeat({ times: 100, until: () => deliveries.length >= 2 }),
          );

          expect(waiting.pollUnsafe()).toBeUndefined();
          expect(deliveries).toEqual([deliveries[0], deliveries[0]]);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(waiting);
          yield* delivered(service, flaky);
          expect(deliveries).toHaveLength(3);
          expect(deliveries[2]).not.toBe(deliveries[0]);
        }).pipe(Effect.provide(engine(pipeline)), durable);
      }),
  );

  it.effect(`${name}: functions that request each other fail instead of waiting forever`, () => {
    const fields = { input: Schema.Int, output: Schema.Int };
    const ping = Fn.make("Ping", fields);
    const pong = Fn.make("Pong", fields);

    const pipeline = Pipeline.make("Cycle", {
      inboxes: [numbers],
      functions: [ping.toLayer({ run: (n) => pong(n) }), pong.toLayer({ run: (n) => ping(n) })],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      const query = Query.from(numbers).select((r) => ({ out: ping.call(r.n) }));
      const failure = yield* Effect.flip(service.evaluate(query));
      expect(String(failure.cause)).toContain("Cyclic logical call to Pong");
    }).pipe(Effect.provide(engine(pipeline)), durable);
  });

  it.effect(
    `${name}: changing a function's version asks again and keeps the earlier answers`,
    () => {
      const runs = Effect.fnUntraced(function* (version: string | number | undefined) {
        let count = 0;

        const echo = Fn.make("Echo", {
          input: Schema.Int,
          output: Schema.Int,
          ...(version !== undefined && { version }),
          run: (n) => Effect.sync(() => (count++, n)),
        });

        const pipeline = Pipeline.make("Versions", { inboxes: [numbers], functions: [echo] });

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const query = Query.from(numbers).select((r) => ({ out: echo.call(r.n) }));
          const rows = yield* service.evaluate(query);
          expect(rows).toEqual([{ out: 1 }]);
        }).pipe(Effect.provide(engine(pipeline)));

        return count;
      });

      return Effect.gen(function* () {
        const counts = yield* Effect.forEach([undefined, 1, "1", 1, undefined, 2], runs, {
          concurrency: 1,
        });

        expect(counts).toEqual([1, 1, 1, 0, 0, 1]);
      }).pipe(durable);
    },
  );

  it.effect(`${name}: a parent gets an answer from each function it gives the same input`, () => {
    const fields = { input: Schema.Int, output: Schema.Int };
    const first = Fn.make("First", { ...fields, run: Effect.succeed });
    const second = Fn.make("Second", { ...fields, run: Effect.succeed });
    const third = Fn.make("Third", { ...fields, run: Effect.succeed });

    const both = Fn.make("Both", {
      input: Schema.Int,
      output: Schema.Array(Schema.Int),
      run: (n) => Fn.all([first(n), second(n)]),
    });

    const unrelated = Fn.make("Unrelated", { ...fields, run: (n) => third(n) });

    const pipeline = Pipeline.make("SameInput", {
      inboxes: [numbers],
      functions: [both, unrelated, first, second, third],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;

      const query = Query.from(numbers).select((r) => ({
        out: both.call(r.n),
        unrelated: unrelated.call(r.n),
      }));

      const rows = yield* service.evaluate(query);
      expect(rows).toEqual([{ out: [1, 1], unrelated: 1 }]);

      // Each parent lists only the children it called.
      const children = yield* service.evaluate(
        // The parent can resume after one answer and ask for the other again.
        Query.from(both.dependencies)
          .select((r) => ({ functionId: r.functionId }))
          .distinct(),
      );

      expect(children.map(({ functionId }) => functionId).sort()).toEqual(["First", "Second"]);
    }).pipe(Effect.provide(engine(pipeline)), durable);
  });

  it.effect(`${name}: a query and a parent share an answer when keys look like numbers`, () => {
    const Row = Schema.Struct({ "10": Schema.Int, "2": Schema.Int, a: Schema.Int });
    const rows = Inbox.make("Rows", { schema: Row });
    let runs = 0;

    const total = Fn.make("Total", {
      input: Row,
      output: Schema.Int,
      run: (row) => Effect.sync(() => (runs++, row["10"] + row["2"] + row.a)),
    });

    const parent = Fn.make("Parent", {
      input: Row,
      output: Schema.Int,
      run: (row) => total(row),
    });

    const pipeline = Pipeline.make("NumberKeys", {
      inboxes: [rows],
      functions: [total, parent],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(rows.insert([{ "10": 1, "2": 2, a: 3 }]));
      const fromQuery = Query.from(rows).select((r) => ({ out: total.call(r) }));
      const fromParent = Query.from(rows).select((r) => ({ out: parent.call(r) }));
      const first = yield* service.evaluate(fromQuery);
      const second = yield* service.evaluate(fromParent);
      expect([first, second]).toEqual([[{ out: 6 }], [{ out: 6 }]]);
      expect(runs).toBe(1);
    }).pipe(Effect.provide(engine(pipeline)), durable);
  });

  it.effect(`${name}: an outbox that uses up its attempts stops without blocking another`, () =>
    Effect.gen(function* () {
      const source = Inbox.make("Jobs", { schema: Schema.Struct({ id: Schema.Int }) });
      const query = Query.from(source).select((r) => ({ id: r.id }));
      const attempts: string[] = [];
      const mirrored = yield* Queue.unbounded<number>();

      const broken = Outbox.make("Broken", {
        query,
        retry: { maxAttempts: 4, initialDelay: 10, multiplier: 3, maxDelay: 35 },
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

      const deliveries = Query.from(broken.deliveries).select((r) => r);

      // Later inserts still finish, the healthy outbox still delivers, and the
      // broken one never sends again.
      const stopped = (id: number) =>
        Effect.gen(function* () {
          const service = yield* pipeline;

          yield* service.evaluate(source.insert([{ id }]));
          const copied = yield* Queue.take(mirrored);
          expect(copied).toBe(id);
          yield* TestClock.adjust("1 hour");
          expect(attempts).toHaveLength(4);
          const rows = yield* service.evaluate(deliveries);
          expect(rows).toHaveLength(id);

          expect(rows.find((r) => r.deliveryId === attempts[0])).toEqual({
            deliveryId: attempts[0],
            changes: [Query.Change(query.schema).cases.Insert.make({ row: { id: 1 } })],
            attempt: 4,
            status: Outbox.Status.cases.Failed.make({ error: "offline" }),
          });

          for (const row of rows.filter((r) => r.deliveryId !== attempts[0])) {
            expect(row).toMatchObject({ attempt: 0, status: Outbox.Status.cases.Queued.make({}) });
          }
        });

      const exhaust = Effect.gen(function* () {
        const service = yield* pipeline;
        // The insert finishes even though its delivery still has retries ahead.
        yield* service.evaluate(source.insert([{ id: 1 }]));
        const copied = yield* Queue.take(mirrored);
        expect(copied).toBe(1);

        for (const [i, delay] of [10, 30, 35].entries()) {
          const rows = yield* service.evaluate(deliveries).pipe(
            Effect.repeat({
              times: 100,
              until: ([row]) => row?.attempt === i + 1 && Outbox.Status.guards.Retrying(row.status),
            }),
          );

          expect(rows[0]).toMatchObject({
            attempt: i + 1,
            status: Outbox.Status.cases.Retrying.make({ error: "offline" }),
          });

          yield* TestClock.adjust(delay - 1);
          expect(attempts).toHaveLength(i + 1);
          yield* TestClock.adjust(1);
        }

        yield* service.evaluate(deliveries).pipe(
          Effect.repeat({
            times: 100,
            until: ([row]) => row !== undefined && Outbox.Status.guards.Failed(row.status),
          }),
        );

        expect(attempts).toHaveLength(4);
        expect(new Set(attempts).size).toBe(1);
        yield* stopped(2);
      });

      // A restart on the same storage leaves the outbox stopped.
      yield* Effect.gen(function* () {
        yield* exhaust.pipe(Effect.provide(engine(pipeline)));

        yield* stopped(3).pipe(Effect.provide(engine(pipeline)));
      }).pipe(durable);
    }),
  );

  it.effect.prop(
    `${name}: batches, retries, failed deliveries and restarts preserve every observation`,
    {
      query: choices,
      left: data.left,
      right: data.right,
      cuts: flags,
      retries: flags,
      // Leave one successful attempt within the default delivery budget.
      failures: Arbitrary.array(Arbitrary.schema(Schema.Boolean), { maxLength: 9 }),
      restart: between(0, 8),
    },
    ({ query, left, right, cuts, retries, failures, restart }) =>
      Effect.gen(function* () {
        const generated = generate(query);
        const context = `${generated.text}\n\n${generated.sql}`;
        const { calls, Double } = doubling();

        const attempts: { deliveryId: string; changes: readonly Query.Change<unknown>[] }[] = [];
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

        // Redeliver the same input after an acknowledgment loss. Acceptance
        // keeps its original ID even if delivery subsequently fails.
        const batches = splitBatches(left, cuts);
        const appends = [insertRight(right), ...batches.map((rows) => L.insert(rows))];

        const append = (service: Pipeline.Service, item: (typeof appends)[number]) =>
          Effect.gen(function* () {
            const evaluation = yield* service.evaluate(item, { wait: false });
            const waiting = yield* Effect.forkChild(evaluation);

            yield* TestClock.adjust("1 second").pipe(
              Effect.repeat({ until: () => waiting.pollUnsafe() !== undefined }),
            );

            yield* Fiber.join(waiting);
            yield* delivered(service, Out, TestClock.adjust("5 minutes"));
            return evaluation.id;
          });

        const evaluationIds: string[] = [];
        const snapshots: (readonly unknown[])[] = [];

        const run = (from: number, to: number) =>
          Effect.gen(function* () {
            const service = yield* pipeline;
            const updates = yield* Queue.unbounded<readonly Query.Change<unknown>[]>();
            let seen: readonly unknown[] = [];

            yield* service.subscribe(Output).pipe(
              Stream.runForEach((changes) => Queue.offer(updates, changes)),
              Effect.forkChild,
            );

            for (const [index, item] of appends.slice(from, to).entries()) {
              const evaluationId = yield* append(service, item);
              const snapshot = yield* service.snapshot(Output).pipe(Effect.orDie);
              evaluationIds.push(evaluationId);
              snapshots.push(snapshot);

              // A subscriber reaches each result by its changes alone.
              while (encode(multiset(seen)) !== encode(multiset(snapshot))) {
                const changes = yield* Queue.take(updates);
                seen = apply(seen, changes);
              }

              // An empty write has no record keys to retry.
              const earlier = Math.floor((from + index) / 2);

              if (retries[from + index] && (earlier !== 0 || right.length > 0)) {
                const again = yield* append(service, appends[earlier]!);

                expect(again, context).toBe(evaluationIds[earlier]);
                const after = yield* service.snapshot(Output).pipe(Effect.orDie);
                expect(multiset(after), context).toEqual(multiset(snapshot));
              }
            }
          });

        const Engine = engine(pipeline);
        const lifetime = Math.min(restart, appends.length);

        yield* Effect.gen(function* () {
          yield* run(0, lifetime).pipe(Effect.provide(Engine));

          yield* run(lifetime, appends.length).pipe(Effect.provide(Engine));
        }).pipe(durable);

        const last = snapshots.at(-1)!;
        const expected = normalize(sqlite(generated.sql, left, right), generated.columns);
        expect(normalize(last as never, generated.columns), context).toEqual(expected);

        // A retried delivery keeps its ID and payload. Distinct deliveries, in
        // order, rebuild the materialized result from nothing, so a destination
        // that deduplicates by ID converges.
        const received = new Map<string, readonly Query.Change<unknown>[]>();

        for (const { deliveryId, changes } of attempts) {
          const previous = received.get(deliveryId);
          expect(previous ?? changes, context).toEqual(changes);
          received.set(deliveryId, changes);
        }

        expect(multiset(apply([], [...received.values()].flat())), context).toEqual(multiset(last));

        // Durable outcomes survive batches and restarts: no argument runs twice.
        expect(new Set(calls).size, `${context}\n\nDouble ran twice for one input`).toBe(
          calls.length,
        );
      }),
    { timeout: 15_000 },
  );
}
