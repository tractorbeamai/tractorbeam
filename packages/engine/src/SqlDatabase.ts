import { Database, Transaction, type Failure } from "@tractorbeam/sdk/internal/Database";
import { decode, encode } from "@tractorbeam/sdk/internal/value";
import { ZSet } from "@tractorbeam/sdk/ZSet";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import { evaluate } from "./internal/evaluate.ts";

const DatabaseError = Schema.TaggedStruct("DatabaseError", { cause: Schema.Unknown });
const failure = (cause: unknown): Failure => DatabaseError.make({ cause });
const invalid = Schema.TaggedStruct("InvalidFrontier", {}).make({});
const frontier = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Int]));
const parseFrontier = Schema.decodeUnknownEffect(frontier);
const encodeFrontier = Schema.encodeEffect(frontier);
type Version = { revision: number; payload: string };

// Reference backend: immutable snapshots trade space for simple recovery. No
// notifications are needed to close the gap between a snapshot and a subscription.
export const layer = Layer.effect(
  Database,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`CREATE TABLE IF NOT EXISTS tb_versions (
    relation TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (relation, revision))`;

    const load = (name: string, revision?: number) =>
      Effect.gen(function* () {
        const [record] = yield* sql<Version>`SELECT revision, payload FROM tb_versions
      WHERE relation = ${name} ${revision === undefined ? sql`` : sql`AND revision = ${revision}`}
      ORDER BY revision DESC LIMIT 1`.pipe(Effect.mapError(failure));

        return {
          revision: record?.revision ?? 0,
          rows: record
            ? yield* Effect.try({
                try: () => decode(record.payload) as ZSet<unknown>,
                catch: failure,
              })
            : [],
        };
      });

    const publish = (name: string, data: ZSet<unknown>) =>
      Effect.gen(function* () {
        const previous = yield* load(name);
        const payload = yield* Effect.try({ try: () => encode(data), catch: failure });

        yield* sql`INSERT INTO tb_versions (relation,revision,payload) VALUES (${name},${previous.revision + 1},${payload})`.pipe(
          Effect.mapError(failure),
        );
      });

    // A frontier must never identify a partial transaction, even when the
    // same relation receives several inserts in the body.
    const commit = <A, E>(body: Effect.Effect<A, E, Transaction>) =>
      Effect.gen(function* () {
        const staged = new Map<string, ZSet<unknown>>();

        const rows = (name: string) =>
          Effect.suspend(() => {
            const written = staged.get(name);
            return written ? Effect.succeed(written) : Effect.map(load(name), (data) => data.rows);
          });

        const replace = (name: string, data: ZSet<unknown>) =>
          Effect.try({
            try: () => {
              staged.set(name, ZSet.consolidate(data));
            },
            catch: failure,
          });

        const tx = Transaction.of({
          rows,
          replace,
          insert: (name, row) =>
            Effect.flatMap(rows(name), (old) => replace(name, [...old, [row, 1n]])),
          query: (query) =>
            Effect.flatMap(rows(query.from), (input) =>
              Effect.try({
                try: () =>
                  evaluate(query, input, () => {
                    throw new Error("Transaction reads require materialized function results");
                  }),
                catch: failure,
              }),
            ),
        });

        const result = yield* Effect.provideService(body, Transaction, tx);

        for (const [name, data] of staged) {
          yield* publish(name, data);
        }

        return result;
      });

    const token = (name: string, revision: number) =>
      encodeFrontier([name, revision]).pipe(Effect.mapError(failure));

    return Database.of({
      commit: (body) =>
        sql
          .withTransaction(commit(body))
          .pipe(Effect.mapError((error) => (SqlError.isSqlError(error) ? failure(error) : error))),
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
                let current = yield* load(name);

                while (current.revision === previous.revision) {
                  yield* Effect.sleep("25 millis");
                  current = yield* load(name);
                }

                return [
                  {
                    frontier: yield* token(name, current.revision),
                    rows: ZSet.difference(current.rows, previous.rows),
                  },
                  current,
                ] as const;
              }),
            );
          }),
        ),
    });
  }),
);
