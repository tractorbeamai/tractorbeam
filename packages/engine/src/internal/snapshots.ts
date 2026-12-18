import { decode, encode } from "@tractorbeam/sdk/internal/value";
import { Plan } from "@tractorbeam/sdk/Query";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Database, Transaction, type Failure } from "./Database.ts";
import { difference, evaluate, inputs } from "./evaluate.ts";

const DatabaseError = Schema.TaggedStruct("DatabaseError", { cause: Schema.Unknown });
export const failure = (cause: unknown): Failure => DatabaseError.make({ cause });
const invalid = Schema.TaggedStruct("InvalidFrontier", {}).make({});
const frontier = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Int]));
const parseFrontier = Schema.decodeUnknownEffect(frontier);
const encodeFrontier = Schema.encodeEffect(frontier);
export type Version = { revision: number; payload: string };

// Reference backend: immutable snapshots trade space for simple recovery. No
// notifications are needed to close the gap between a snapshot and a subscription.
export function make(
  read: (name: string, revision?: number) => Effect.Effect<Version | undefined, Failure>,
  publish: (writes: ReadonlyMap<string, string>) => Effect.Effect<void, Failure>,
) {
  const load = (name: string, revision?: number) =>
    Effect.gen(function* () {
      const record = yield* read(name, revision);

      return {
        revision: record?.revision ?? 0,
        rows: record
          ? yield* Effect.try({
              try: () => decode(record.payload) as readonly unknown[],
              catch: failure,
            })
          : [],
      };
    });

  // A frontier must never identify a partial transaction, even when the
  // same relation receives several inserts in the body.
  const commit = <A, E>(body: Effect.Effect<A, E, Transaction>) =>
    Effect.gen(function* () {
      const staged = new Map<string, readonly unknown[]>();

      const rows = (name: string) =>
        Effect.suspend(() => {
          const written = staged.get(name);
          return written ? Effect.succeed(written) : Effect.map(load(name), (data) => data.rows);
        });

      const replace = (name: string, data: readonly unknown[]) =>
        Effect.sync(() => {
          staged.set(name, data);
        });

      const collect: Transaction["Service"]["collect"] = (query) =>
        Effect.flatMap(
          Effect.forEach(
            inputs(query),
            (name) => Effect.map(rows(name), (data) => [name, data] as const),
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
                query[Plan].pipe(Schema.toType, Schema.Array, Schema.decodeUnknownEffect),
              ),
            ),
        );

      const tx = Transaction.of({
        rows,
        replace,
        insert: (name, row) => Effect.flatMap(rows(name), (old) => replace(name, [...old, row])),
        collect,
        first: (query) => Effect.map(collect(query), (found) => Arr.head(found)),
      });

      const result = yield* Effect.provideService(body, Transaction, tx);

      const writes = yield* Effect.try({
        try: () => new Map([...staged].map(([name, data]) => [name, encode(data)])),
        catch: failure,
      });

      yield* publish(writes);

      return result;
    });

  const token = (name: string, revision: number) =>
    encodeFrontier([name, revision]).pipe(Effect.mapError(failure));

  return Database.of({
    commit,
    snapshot: (name) =>
      Effect.flatMap(load(name), (data) =>
        Effect.map(token(name, data.revision), (frontier) => ({ rows: data.rows, frontier })),
      ),
    subscribe: (name, after) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const [relation, revision] = yield* parseFrontier(after).pipe(
            Effect.mapError(() => invalid),
          );

          if (relation !== name || revision < 0) {
            return yield* Effect.fail(invalid);
          }

          const start = yield* load(name, revision);

          if (start.revision !== revision) {
            return yield* Effect.fail(invalid);
          }

          return Stream.unfold(start, (previous) =>
            Effect.gen(function* () {
              const current = yield* load(name).pipe(
                Effect.repeat({
                  schedule: Schedule.spaced("25 millis"),
                  until: (latest) => latest.revision !== previous.revision,
                }),
              );

              return [
                {
                  frontier: yield* token(name, current.revision),
                  changes: difference(current.rows, previous.rows),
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
