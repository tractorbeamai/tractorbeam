import { expect, it } from "@effect/vitest";
import { Outbox, Pipeline } from "@tractorbeam/sdk";
import type * as PipelineEngine from "@tractorbeam/sdk/PipelineEngine";
import type { Change } from "@tractorbeam/sdk/Query";
import type * as Worker from "@tractorbeam/sdk/Worker";
import * as Arbitrary from "effect/Arbitrary";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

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
          yield* service.append(L, "left", left);
          yield* service.append(R, "right", right);
          return yield* service.collect(generated.query);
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
          query: generated.query.materialize(),
          // The destination may fail after receiving a delivery, as on a lost acknowledgment.
          to: (batch) => {
            attempts.push(batch);
            return failures[failure++] ? Effect.fail("acknowledgment lost") : Effect.void;
          },
        });

        const pipeline = Pipeline.make("Laws", {
          inboxes: [L, R],
          functions: [Double],
          outboxes: [Out],
        });

        const batches: (typeof left)[] = [];

        for (const [index, row] of left.entries()) {
          if (!batches.length || cuts[index]) {
            batches.push([]);
          }

          batches.at(-1)!.push(row);
        }

        // Each append is retried with the same ID until it succeeds. A failed
        // delivery fails the append after its commit; the retry delivers it.
        const appends = [
          { id: "right", send: (service: Pipeline.Service) => service.append(R, "right", right) },
          ...batches.map((rows, i) => ({
            id: `left-${i}`,
            send: (service: Pipeline.Service) => service.append(L, `left-${i}`, rows),
          })),
          // A final empty batch drains any delivery that failed on the last append.
          { id: "drain", send: (service: Pipeline.Service) => service.append(L, "drain", []) },
        ];

        const appendUntilAccepted = (service: Pipeline.Service, item: (typeof appends)[number]) =>
          item.send(service).pipe(Effect.retry({ times: 20 }), Effect.orDie);

        const receipts = new Map<string, string>();
        const snapshots: { frontier: string; rows: readonly unknown[] }[] = [];

        const run = (from: number, to: number) =>
          Effect.gen(function* () {
            const service = yield* pipeline;

            for (const [index, item] of appends.slice(from, to).entries()) {
              const receipt = yield* appendUntilAccepted(service, item);
              const snapshot = yield* service.snapshot(generated.query).pipe(Effect.orDie);
              receipts.set(item.id, receipt);
              snapshots.push(snapshot);

              // Retrying an accepted batch returns its receipt and adds nothing.
              if (retries[from + index]) {
                const earlier = appends[Math.floor((from + index) / 2)]!;
                const again = yield* appendUntilAccepted(service, earlier);

                expect(again, context).toBe(receipts.get(earlier.id));
                const after = yield* service.snapshot(generated.query).pipe(Effect.orDie);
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
              service.subscribe(generated.query, start.frontier).pipe(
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
