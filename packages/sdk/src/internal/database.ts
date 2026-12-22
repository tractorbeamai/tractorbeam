import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { demand } from "./demand.ts";
import type { KeyParts } from "./fn.ts";
import { type Frame, InvalidCursor, type Snapshot } from "./pipelineEngine.ts";
import { Change, type Fields, inputs, Plan, type Query } from "./query.ts";

export class DatabaseError extends Schema.TaggedError<DatabaseError>(
  "@tractorbeam/sdk/internal/database/DatabaseError",
)("DatabaseError", { cause: Schema.Defect() }) {
  static refail<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, DatabaseError, R> {
    return Effect.mapError(effect, (cause) =>
      Schema.is(DatabaseError)(cause) ? cause : DatabaseError.make({ cause }),
    );
  }
}

// A view's query can't be computed from the stored rows, such as after an
// overflow. The database itself still works.
export class ViewError extends Schema.TaggedError<ViewError>(
  "@tractorbeam/sdk/internal/database/ViewError",
)("ViewError", { view: Schema.String, cause: Schema.Defect() }) {}

// The database keeps the encoded side of each schema, so transformations round-trip
// on read. The key names a row. Rows have no order.
export interface Table<A> {
  readonly id: string;
  readonly schema: Schema.Schema<A>;
  key(row: A): string;
}

export function table<const N extends string, F extends Fields>(
  id: N,
  schema: Schema.Struct<F>,
  options: Pick<Table<Schema.Struct.Type<F>>, "key">,
) {
  return { kind: "table" as const, id, schema, ...options };
}

// What a name in a query refers to: a query over defined tables, another view,
// or rows copied earlier.
export type Source =
  | Query<any>
  | View<any>
  | { readonly schema: Schema.Schema<any>; readonly copied: readonly unknown[] };

// Where a query finds what is recorded about one function's calls.
export type Answers = {
  readonly key: KeyParts;
  readonly input: Schema.Schema<any>;
  // One row for each call that has an answer.
  readonly recorded: Query<{ key: Schema.Schema<string>; value: Schema.Schema<any> }>;
  // One row for each call that won't run again, with or without an answer.
  readonly settled: Query<{ key: Schema.Schema<string> }>;
};

// One use of a function by a query. Equal calls have equal keys.
export type Use = { readonly functionId: string; readonly key: string; readonly input: unknown };

// A query that the database keeps current. Every transaction that writes to a table
// defined together with the view adds a version, so that a cursor can name one.
// The view has no rows before the first.
export interface View<A> {
  readonly id: string;
  readonly schema: Schema.Schema<A>;
  readonly query: Query<Fields>;
  readonly sources: ReadonlyMap<string, Source>;
  readonly answers: ReadonlyMap<string, Answers>;
  // For each call in the query, a view with a row for each use of it.
  readonly uses: readonly {
    readonly functionId: string;
    readonly level: number;
    readonly view: View<Omit<Use, "functionId">>;
  }[];
}

export function view<F extends Fields>(
  id: string,
  query: Query<F>,
  { sources, answers }: Pick<View<unknown>, "sources" | "answers">,
): View<Schema.Struct.Type<F>> {
  const uses = demand(query[Plan]).map(({ functionId, level, uses }, index) => {
    const { input } = answers.get(functionId)!;
    const schema = Schema.Struct({ key: Schema.String, input });
    const query = { schema, [Plan]: uses };
    const view = { id: `${id}/uses/${index}`, schema, query, sources, answers, uses: [] };
    return { functionId, level, view };
  });

  return { id, schema: Schema.toType(query.schema), query, sources, answers, uses };
}

// The same view over other queries, such as the inputs up to a position.
export function over<A>(target: View<A>, fixed: ReadonlyMap<string, Query<any>>): View<A> {
  const sources = new Map<string, Source>(target.sources);

  for (const name of inputs(target.query)) {
    const source = fixed.get(name) ?? target.sources.get(name)!;
    sources.set(name, "query" in source ? over(source, fixed) : source);
  }

  return view(target.id, target.query, { sources, answers: target.answers }) as View<A>;
}

export type Reads = {
  // The key under which `recorded` holds the answer to a call with this input.
  readonly memoKey: (
    answers: Answers,
    input: unknown,
  ) => Effect.Effect<string, DatabaseError | Schema.SchemaError>;
  readonly get: <A>(table: Table<A>, key: string) => Effect.Effect<A | undefined, DatabaseError>;
  // Reads defined tables and never dispatches a function.
  readonly query: <F extends Fields>(
    query: Query<F>,
  ) => Effect.Effect<readonly Schema.Struct.Type<F>[], DatabaseError>;
  // A view's current rows, including this transaction's writes. An installed
  // view's rows read as stored, and any other's as its query computes them.
  readonly rows: <A>(view: View<A>) => Effect.Effect<readonly A[], DatabaseError | ViewError>;
  // Every use of a function by a view's query, as far as recorded answers show.
  readonly uses: (view: View<any>) => Effect.Effect<readonly Use[], DatabaseError | ViewError>;
};

// How far a finite query got: the uses it waits for, or its rows once there are none.
export type Progress<A> = { readonly rows: readonly A[]; readonly needs: readonly Use[] };

// Transaction reads include its own writes, as the database will return them. A row
// its table can't encode is a SchemaError, so callers can tell bad data from an
// unavailable database.
export class Transaction extends Context.Service<
  Transaction,
  Reads & {
    // Writes one row under its key and returns it as a later read will.
    readonly put: <A>(
      table: Table<A>,
      row: A,
    ) => Effect.Effect<A, DatabaseError | Schema.SchemaError>;
    readonly delete: <A>(table: Table<A>, key: string) => Effect.Effect<void, DatabaseError>;
    // How an installed view's rows differ from before the transaction.
    readonly changes: <A>(
      view: View<A>,
    ) => Effect.Effect<readonly Change<A>[], DatabaseError | ViewError>;
    // The uses that an installed view's query gained in the transaction.
    readonly newUses: (view: View<any>) => Effect.Effect<readonly Use[], DatabaseError | ViewError>;
  }
>()("@tractorbeam/sdk/internal/database/Transaction") {}

export class Database extends Context.Service<
  Database,
  Reads & {
    // Starts a finite query over a view that isn't installed. Each run of the inner
    // effect goes as far as recorded answers allow, finishing the views it reads
    // first. It reads the `fixed` queries in place of the sources they name, and
    // copies any other source when it first needs it, so the result can't keep changing.
    readonly read: <A>(
      view: View<A>,
      fixed: ReadonlyMap<string, Query<any>>,
    ) => Effect.Effect<Effect.Effect<Progress<A>, DatabaseError | ViewError>>;
    // Creates the tables and installs the views over them. Fails if the database
    // already holds a table with other columns.
    readonly define: (
      ...definitions: readonly (Table<any> | View<any>)[]
    ) => Effect.Effect<void, DatabaseError>;
    // Commits the writes together with the views they change.
    readonly transaction: <A, E>(
      body: Effect.Effect<A, E, Transaction>,
    ) => Effect.Effect<A, E | DatabaseError | ViewError>;
    readonly snapshot: <A>(view: View<A>) => Effect.Effect<Snapshot<A>, DatabaseError>;
    readonly subscribe: <A>(
      view: View<A>,
      after: string,
    ) => Stream.Stream<Frame<A>, DatabaseError | InvalidCursor>;
  }
>()("@tractorbeam/sdk/internal/database") {}

export function transaction<A, E>(body: Effect.Effect<A, E, Transaction>) {
  return Effect.flatMap(Database, (db) => db.transaction(body));
}

const Cursor = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Int]));
const decodeCursor = Schema.decodeUnknownEffect(Cursor);

const encodeCursor = (relation: string, revision: number) =>
  Schema.encodeEffect(Cursor)([relation, revision]).pipe(DatabaseError.refail);

// Tables need no services, which Table's contract states.
export const codec = <A>(schema: Schema.Schema<A>) =>
  schema.pipe(Schema.toCodecJson, Schema.fromJsonString) as unknown as Schema.Codec<A, string>;

// Finds uses by reading the views derived from the query.
export const usesOf =
  (rows: Reads["rows"]): Reads["uses"] =>
  ({ uses }) =>
    Effect.map(
      Effect.forEach(
        uses,
        ({ functionId, view }) =>
          Effect.map(rows(view), (found) => found.map((use): Use => ({ functionId, ...use }))),
        { concurrency: 1 },
      ),
      (found) => found.flat(),
    );

const RowChange = Change(Schema.Unknown);

// Match occurrences by value, not object identity. Replacing one copy of a
// duplicated row removes just that copy, even after a storage round trip.
function difference(next: readonly unknown[], previous: readonly unknown[]) {
  const remaining = MutableHashMap.empty<unknown, unknown[]>();
  const inserts: Change<unknown>[] = [];

  for (const row of previous) {
    const copies = MutableHashMap.get(remaining, row);

    if (Option.isSome(copies)) {
      copies.value.push(row);
    } else {
      MutableHashMap.set(remaining, row, [row]);
    }
  }

  for (const row of next) {
    const copies = MutableHashMap.get(remaining, row);

    if (Option.isSome(copies) && copies.value.length) {
      copies.value.pop();
    } else {
      inserts.push(RowChange.cases.Insert.make({ row }));
    }
  }

  const removes = [...MutableHashMap.values(remaining)].flatMap((copies) =>
    copies.map((row) => RowChange.cases.Remove.make({ row })),
  );

  return [...removes, ...inserts];
}

// A transaction stores new versions only when it ends, so until then a view's latest
// version holds its rows from before.
export function changesOf(
  rows: Reads["rows"],
  load: Load,
): Pick<Transaction["Service"], "changes" | "newUses"> {
  const changes = <A>(view: View<A>) =>
    Effect.zipWith(
      rows(view),
      load(view),
      (next, last) => difference(next, last.rows) as readonly Change<A>[],
    );

  return {
    changes,
    newUses: ({ uses }) =>
      Effect.map(
        Effect.forEach(
          uses,
          ({ functionId, view }) =>
            Effect.map(changes(view), (found) =>
              found
                .filter(({ _tag }) => _tag === "Insert")
                .map(({ row }): Use => ({ functionId, ...row })),
            ),
          { concurrency: 1 },
        ),
        (found) => found.flat(),
      ),
  };
}

// The views that `define` installs for the given ones.
export const installs = (definitions: readonly (Table<any> | View<any>)[]) =>
  definitions
    .filter((definition) => "query" in definition)
    .flatMap((view): readonly View<unknown>[] => [view, ...view.uses.map((use) => use.view)]);

export const finite =
  ({ query, rows }: Pick<Reads, "query" | "rows">): Database["Service"]["read"] =>
  <A>(target: View<A>, fixed: ReadonlyMap<string, Query<any>>) =>
    Effect.sync(() => {
      const { answers } = target;
      const sources = new Map<string, Source>(fixed);
      const steps: View<any>[] = [];

      // A view comes after the ones it reads.
      const add = <B>(item: View<B>): View<B> => {
        for (const name of inputs(item.query)) {
          const source = target.sources.get(name);

          if (source && "query" in source && !sources.has(name)) {
            sources.set(name, add(source));
          }
        }

        const step = view(item.id, item.query, { sources, answers }) as View<B>;
        steps.push(step);
        return step;
      };

      const last = add(target);

      return Effect.gen(function* () {
        for (const step of steps) {
          for (const name of inputs(step.query)) {
            if (!sources.has(name)) {
              const stored = target.sources.get(name) as Query<Fields>;
              const copied = yield* query(stored);
              sources.set(name, { schema: Schema.toType(stored.schema), copied });
            }
          }

          const levels = Map.groupBy(step.uses, ({ level }) => level);

          for (const [, level] of [...levels].sort(([a], [b]) => a - b)) {
            const needs: Use[] = [];

            for (const { functionId, view } of level) {
              const settled = yield* query(answers.get(functionId)!.settled);
              const keys = new Set(settled.map(({ key }) => key));

              for (const use of yield* rows(view)) {
                if (!keys.has(use.key)) {
                  needs.push({ functionId, ...use });
                }
              }
            }

            if (needs.length) {
              return { rows: [], needs };
            }
          }
        }

        return { rows: yield* rows(last), needs: [] };
      });
    });

type Load = <A>(
  view: View<A>,
  revision?: number,
) => Effect.Effect<{ readonly revision: number; readonly rows: readonly A[] }, DatabaseError>;

// Reads a view's stored versions. A transaction invalidates the views it may have
// changed by ID.
export function feeds(
  reactivity: Reactivity.Reactivity,
  load: Load,
): Pick<Database["Service"], "snapshot" | "subscribe"> {
  return {
    snapshot: (view) =>
      Effect.flatMap(load(view), (data) =>
        Effect.map(encodeCursor(view.id, data.revision), (cursor) => ({
          rows: data.rows,
          cursor,
        })),
      ),
    subscribe: <A>(view: View<A>, after: string) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const [relation, revision] = yield* decodeCursor(after).pipe(
            Effect.mapError((cause) => InvalidCursor.make({ cause })),
          );

          if (relation !== view.id || revision < 0) {
            return yield* InvalidCursor.make();
          }

          const start = yield* load(view, revision);

          if (start.revision !== revision) {
            return yield* InvalidCursor.make();
          }

          // Load a version only when the subscriber asks for more, so a slow one
          // skips to the latest instead of queueing every version.
          return reactivity.stream([view.id], Effect.void).pipe(
            Stream.mapAccumEffect(
              () => start,
              Effect.fnUntraced(function* (previous) {
                const current = yield* load(view);

                if (current.revision === previous.revision) {
                  return [previous, []] as const;
                }

                const cursor = yield* encodeCursor(view.id, current.revision);
                const changes = difference(current.rows, previous.rows) as Change<A>[];
                return [current, [{ cursor, changes }]] as const;
              }),
            ),
          );
        }),
      ),
  };
}
