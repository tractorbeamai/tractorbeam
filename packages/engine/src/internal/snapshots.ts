import { InvalidFrontier } from "@tractorbeam/sdk/PipelineEngine";
import type { Change } from "@tractorbeam/sdk/Query";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Database, DatabaseError, Transaction, type Failure, type Table } from "./database.ts";
import { difference, evaluate, inputs } from "./evaluate.ts";

const failure = (cause: unknown) => DatabaseError.make({ cause });
const Frontier = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Int]));
const decodeFrontier = Schema.decodeUnknownEffect(Frontier);

const encodeFrontier = (relation: string, revision: number) =>
  Schema.encodeEffect(Frontier)([relation, revision]).pipe(DatabaseError.refail);

export type Version = { revision: number; payload: string };

// Reference backend: immutable snapshots trade space for simple recovery. No
// notifications are needed to close the gap between a snapshot and a subscription.
// Build each schema's storage codec once, as PersistedQueue caches its queue
// schemas. Tables need no services, which Table's contract states.
const codecs = new WeakMap<Schema.Top, Schema.Codec<readonly unknown[], string>>();

function codec<A>({ schema }: Table<A>) {
  let cached = codecs.get(schema);

  if (cached === undefined) {
    const json = schema.pipe(Schema.Array, Schema.toCodecJson, Schema.fromJsonString);
    cached = json as unknown as Schema.Codec<readonly unknown[], string>;
    codecs.set(schema, cached);
  }

  return cached as Schema.Codec<readonly A[], string>;
}

export function make(
  read: (name: string, revision?: number) => Effect.Effect<Version | undefined, Failure>,
  publish: (writes: ReadonlyMap<string, string>) => Effect.Effect<void, Failure>,
) {
  const load = Effect.fnUntraced(function* <A>(table: Table<A>, revision?: number) {
    const record = yield* read(table.id, revision);

    return {
      revision: record?.revision ?? 0,
      rows: record
        ? yield* Schema.decodeEffect(codec(table))(record.payload).pipe(DatabaseError.refail)
        : [],
    };
  });

  // A frontier must never identify a partial transaction, even when the
  // same relation receives several inserts in the body.
  const commit = Effect.fnUntraced(function* <A, E>(body: Effect.Effect<A, E, Transaction>) {
    const staged = new Map<string, { table: Table<unknown>; rows: readonly unknown[] }>();

    const rows = <R>(table: Table<R>) =>
      Effect.suspend(() => {
        const written = staged.get(table.id);

        return written
          ? Effect.succeed(written.rows as readonly R[])
          : Effect.map(load(table), (data) => data.rows);
      });

    const replace = <R>(table: Table<R>, data: readonly R[]) =>
      Effect.sync(() => {
        staged.set(table.id, { table, rows: data });
      });

    const collect: Transaction["Service"]["collect"] = (query, tables) =>
      Effect.flatMap(
        Effect.forEach(
          inputs(query),
          (name) => {
            const table = tables.find((t) => t.id === name);

            return table
              ? Effect.map(rows(table), (data) => [name, data] as const)
              : Effect.fail(failure(`Unknown input: ${name}`));
          },
          { concurrency: 1 },
        ),
        (input) =>
          Effect.try({
            try: () =>
              evaluate(query, new Map(input), () => {
                throw new Error("Transaction reads require materialized function results");
              }),
            catch: failure,
          }).pipe(
            Effect.flatMap(
              query.schema.pipe(Schema.toType, Schema.Array, Schema.decodeUnknownEffect),
            ),
          ),
      );

    const tx = Transaction.of({
      rows,
      replace,
      insert: (table, row) => Effect.flatMap(rows(table), (old) => replace(table, [...old, row])),
      collect,
      first: (query, tables) => Effect.map(collect(query, tables), Arr.head),
    });

    const result = yield* Effect.provideService(body, Transaction, tx);

    const writes = new Map<string, string>();

    for (const [name, { table, rows }] of staged) {
      const payload = yield* Schema.encodeEffect(codec(table))(rows).pipe(DatabaseError.refail);
      writes.set(name, payload);
    }

    yield* publish(writes);

    return result;
  });

  return Database.of({
    commit,
    snapshot: (table) =>
      Effect.flatMap(load(table), (data) =>
        Effect.map(encodeFrontier(table.id, data.revision), (frontier) => ({
          rows: data.rows,
          frontier,
        })),
      ),
    subscribe: <A>(table: Table<A>, after: string) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const [relation, revision] = yield* decodeFrontier(after).pipe(
            Effect.mapError((cause) => InvalidFrontier.make({ cause })),
          );

          if (relation !== table.id || revision < 0) {
            return yield* InvalidFrontier.make();
          }

          const start = yield* load(table, revision);

          if (start.revision !== revision) {
            return yield* InvalidFrontier.make();
          }

          // TODO: Explore Reactivity.stream keyed by relation instead of polling.
          // SqlClient already defers invalidations until commit. Polling stays
          // necessary only while another process can write the same storage.
          return Stream.unfold(start, (previous) =>
            Effect.gen(function* () {
              const current = yield* load(table).pipe(
                Effect.repeat({
                  schedule: Schedule.spaced("25 millis"),
                  until: (latest) => latest.revision !== previous.revision,
                }),
              );

              return [
                {
                  frontier: yield* encodeFrontier(table.id, current.revision),
                  changes: difference(current.rows, previous.rows) as Change<A>[],
                },
                current,
              ] as const;
            }),
          );
        }),
      ),
  });
}

export const layerMemory = Layer.sync(Database, () => {
  const history = new Map<string, Version[]>();
  return make(
    (name, revision) =>
      Effect.sync(() => {
        const versions = history.get(name);
        return versions?.[(revision ?? versions.length) - 1];
      }),
    (writes) =>
      Effect.sync(() => {
        for (const [name, payload] of writes) {
          const versions = history.get(name) ?? [];
          versions.push({ revision: versions.length + 1, payload });
          history.set(name, versions);
        }
      }),
  );
});
