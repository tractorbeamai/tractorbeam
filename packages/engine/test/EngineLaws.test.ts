import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { layerMemory, SqlPipelineEngine } from "@tractorbeam/engine";
import { Outbox, Pipeline } from "@tractorbeam/sdk";
import { encode } from "@tractorbeam/sdk/internal/value";
import type { Change } from "@tractorbeam/sdk/Query";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { choices, data, doubling, generate, L, normalize, R, sqlite } from "./generatedQueries.ts";

// Apply changes one occurrence at a time. A removal must match a row by value.
function apply(rows: readonly unknown[], changes: readonly Change<unknown>[]) {
  const result = [...rows];

  for (const change of changes) {
    if (change._tag === "Insert") {
      result.push(change.row);
    } else {
      const index = result.findIndex((row) => encode(row) === encode(change.row));

      if (index < 0) {
        throw new Error(`Removed a row that was not present: ${encode(change.row)}`);
      }

      result.splice(index, 1);
    }
  }

  return result;
}

const multiset = (rows: readonly unknown[]) => rows.map((row) => encode(row)).toSorted();

const flags = Arbitrary.array(Arbitrary.schema(Schema.Boolean), { maxLength: 12 });

// Engines owe a pipeline the same rows regardless of batching, retries,
// delivery failures and restarts, and an exact change history between snapshots.
for (const backend of ["memory", "sqlite"] as const) {
  it.effect.prop(
    `${backend}: batches, retries, failed deliveries and restarts preserve every observation`,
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
        const lifetime = backend === "sqlite" ? Math.min(restart, appends.length) : appends.length;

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

        // The SQLite client outlives both engine lifetimes, like a file on disk.
        const observed =
          backend === "memory"
            ? yield* frames(0).pipe(Effect.provide(layerMemory(pipeline)))
            : yield* Effect.gen(function* () {
                const Engine = SqlPipelineEngine.layer(pipeline);
                yield* run(0, lifetime).pipe(Effect.provide(Engine));
                return yield* frames(lifetime).pipe(Effect.provide(Engine));
              }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })));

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
    { timeout: 60_000, arbitrary: { runs: 200 } },
  );
}
