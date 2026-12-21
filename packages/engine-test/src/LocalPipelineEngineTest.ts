import { expect, it } from "@effect/vitest";
import { Fn, Inbox, Outbox, Pipeline, Query, View } from "@tractorbeam/sdk";
import type { Change } from "@tractorbeam/sdk/Query";
import * as Arbitrary from "effect/Arbitrary";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  choices,
  data,
  doubling,
  generate,
  L,
  normalize,
  R,
  sqlite,
} from "./internal/generatedQueries.ts";
import type { Engine } from "./internal/properties.ts";
import { apply, multiset } from "./internal/rows.ts";

const flags = Arbitrary.array(Arbitrary.schema(Schema.Boolean), { maxLength: 12 });

/**
 * Checks LocalPipelineEngine's concurrent dispatch, delivery policy and
 * full version history. With persistent storage, also reopen during a run.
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
            { id: "jobs", wait: false },
          );

          const waiting = yield* Effect.forkChild(evaluation.await);
          const delivered = yield* Deferred.await(healthy);
          expect(delivered).toBe(2);
          expect(calls).toBe(failures + 1);

          yield* TestClock.adjust("1 second").pipe(
            Effect.repeat({ times: 100, until: () => deliveries.length >= 2 }),
          );

          expect(waiting.pollUnsafe()).toBeUndefined();
          expect(deliveries).toEqual([deliveries[0], deliveries[0]]);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(waiting);
          expect(deliveries).toHaveLength(3);
          expect(deliveries[2]).not.toBe(deliveries[0]);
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
      const terminal = () => ({ outbox: "Broken", deliveryId: attempts[0], attempts: 4 });

      // Later evaluations fail at once, the healthy outbox still delivers, and
      // the broken one never sends again.
      const stopped = (id: number) =>
        Effect.gen(function* () {
          const service = yield* pipeline;

          const evaluation = yield* service.evaluate(source.insert([{ id }]), {
            id: String(id),
            wait: false,
          });

          const failure = yield* Effect.flip(evaluation.await);
          const delivered = yield* Queue.take(mirrored);
          expect(Schema.is(Outbox.Undeliverable)(failure.cause)).toBe(true);
          expect(failure.cause).toMatchObject(terminal());
          expect(delivered).toBe(id);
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

        const evaluation = yield* service.evaluate(source.insert([{ id: 1 }]), {
          id: "1",
          wait: false,
        });

        const waiting = yield* evaluation.await.pipe(Effect.flip, Effect.forkChild);
        const delivered = yield* Queue.take(mirrored);
        expect(delivered).toBe(1);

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
          expect(waiting.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust(1);
        }

        const failure = yield* Fiber.join(waiting);
        expect(Schema.is(Outbox.Undeliverable)(failure.cause)).toBe(true);
        expect(failure.cause).toMatchObject(terminal());
        expect(attempts).toHaveLength(4);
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
    `${name}: batches, retries, failed deliveries and restarts preserve every observation`,
    {
      query: choices,
      left: data.left,
      right: data.right,
      cuts: flags,
      retries: flags,
      // Leave one successful attempt within the default delivery budget.
      failures: Arbitrary.array(Arbitrary.schema(Schema.Boolean), { maxLength: 9 }),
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
          { id: "right", insert: R.insert(right) },
          ...batches.map((rows, i) => ({ id: `left-${i}`, insert: L.insert(rows) })),
        ];

        const append = (service: Pipeline.Service, item: (typeof appends)[number]) =>
          Effect.gen(function* () {
            const evaluation = yield* service.evaluate(item.insert, { id: item.id, wait: false });
            const waiting = yield* Effect.forkChild(evaluation.await);

            yield* TestClock.adjust("1 second").pipe(
              Effect.repeat({ until: () => waiting.pollUnsafe() !== undefined }),
            );

            yield* Fiber.join(waiting);
            return evaluation.id;
          });

        const evaluationIds = new Map<string, string>();
        const snapshots: { cursor: string; rows: readonly unknown[] }[] = [];

        const run = (from: number, to: number) =>
          Effect.gen(function* () {
            const service = yield* pipeline;

            for (const [index, item] of appends.slice(from, to).entries()) {
              const evaluationId = yield* append(service, item);
              const snapshot = yield* service.snapshot(Output).pipe(Effect.orDie);
              evaluationIds.set(item.id, evaluationId);
              snapshots.push(snapshot);

              // Retrying an accepted batch returns its original ID and adds nothing.
              if (retries[from + index]) {
                const earlier = appends[Math.floor((from + index) / 2)]!;
                const again = yield* append(service, earlier);

                expect(again, context).toBe(evaluationIds.get(earlier.id));
                const after = yield* service.snapshot(Output).pipe(Effect.orDie);
                expect(multiset(after.rows), context).toEqual(multiset(snapshot.rows));
              }
            }

            return service;
          });

        const Engine = engine(pipeline);
        const lifetime = reopen ? Math.min(restart, appends.length) : 0;

        yield* Effect.gen(function* () {
          if (reopen) {
            yield* run(0, lifetime).pipe(Effect.provide(Engine));
          }

          yield* Effect.gen(function* () {
            const service = yield* run(lifetime, appends.length);
            const last = snapshots.at(-1)!;

            // The snapshot store retains every version, even across a reopen.
            for (const start of snapshots) {
              if (start.cursor === last.cursor) {
                continue;
              }

              const frames = yield* service.subscribe(Output, start.cursor).pipe(
                Stream.takeUntil((frame) => frame.cursor === last.cursor),
                Stream.runCollect,
              );

              expect(frames.at(-1)?.cursor, context).toBe(last.cursor);
              const rows = frames.reduce((rows, frame) => apply(rows, frame.changes), start.rows);
              expect(multiset(rows), context).toEqual(multiset(last.rows));
            }
          }).pipe(Effect.provide(Engine));
        }).pipe(durable);

        const last = snapshots.at(-1)!;
        const expected = normalize(sqlite(generated.sql, left, right), generated.columns);
        expect(normalize(last.rows as never, generated.columns), context).toEqual(expected);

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
