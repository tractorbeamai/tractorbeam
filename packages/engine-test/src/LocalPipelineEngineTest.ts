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
 * Checks the snapshot interpreter's concurrent dispatch, delivery policy and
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
    `${name}: batches, retries, failed deliveries and restarts preserve every observation`,
    {
      query: choices,
      left: data.left,
      right: data.right,
      cuts: flags,
      retries: flags,
      // This property needs eventual success. The exhaustion case above covers ten failures.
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
              if (start.frontier === last.frontier) {
                continue;
              }

              const frames = yield* service.subscribe(Output, start.frontier).pipe(
                Stream.takeUntil((frame) => frame.frontier === last.frontier),
                Stream.runCollect,
              );

              expect(frames.at(-1)?.frontier, context).toBe(last.frontier);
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
