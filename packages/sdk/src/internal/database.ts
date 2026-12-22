import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { demand } from "./demand.ts";
import { calledFunctions, difference, evaluate, inputs, pending } from "./evaluate.ts";
import type { KeyParts } from "./fn.ts";
import { type Frame, InvalidCursor, type Snapshot } from "./pipelineEngine.ts";
import { type Change, type Fields, Plan, type Query } from "./query.ts";
import { encode, project } from "./value.ts";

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

const memoKey = ({ prefix, fields }: KeyParts, input: unknown) =>
  encode([...prefix, ...(fields ? project(input, fields) : [input])]);

// Every database finds uses the same way: by reading the views derived from the query.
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

// Reads a view's stored versions, which every database keeps. A transaction
// invalidates the views it may have changed by ID.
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

// One table's rows by key, or one view's versions, as JSON.
type Stored = {
  readonly rows: Map<string, string>;
  readonly versions: string[];
};

type State = Map<string, Stored>;

const makeMemory = Effect.gen(function* () {
  const reactivity = yield* Reactivity.make;
  const committed = yield* SynchronizedRef.make<State>(new Map());
  const tables = new Map<string, Table<unknown>>();
  // The views defined together with each table.
  const installed = new Map<string, readonly View<unknown>[]>();
  const current = new Set<View<unknown>>();

  const decode = <A>(schema: Schema.Schema<A>, payload: string) =>
    Schema.decodeEffect(codec(schema))(payload).pipe(DatabaseError.refail);

  const load = Effect.fnUntraced(function* <A>(from: State, view: View<A>, revision?: number) {
    const { versions } = from.get(view.id)!;
    const at = revision ?? versions.length;
    const payload = versions[at - 1];

    return payload === undefined
      ? { revision: 0, rows: [] }
      : { revision: at, rows: yield* decode(Schema.Array(view.schema), payload) };
  });

  const query = Effect.fnUntraced(function* <F extends Fields>(from: State, query: Query<F>) {
    const sources = new Map<string, readonly unknown[]>();

    for (const id of inputs(query)) {
      const table = tables.get(id);

      if (!table) {
        return yield* DatabaseError.make({ cause: `Unknown table: ${id}` });
      }

      const decodeRow = Schema.decodeEffect(codec(table.schema));

      const rows = yield* Effect.forEach(
        from.get(id)!.rows.values(),
        (payload) => decodeRow(payload),
        { concurrency: 1 },
      ).pipe(DatabaseError.refail);

      sources.set(id, rows);
    }

    return yield* Effect.try({
      try: () =>
        evaluate(query, sources, () => {
          throw new Error("Database queries require recorded function results");
        }) as Schema.Struct.Type<F>[],
      catch: (cause) => DatabaseError.make({ cause }),
    });
  });

  const compute = Effect.fnUntraced(function* (
    from: State,
    view: View<unknown>,
  ): Effect.fn.Return<readonly unknown[], DatabaseError | ViewError> {
    const sources = new Map<string, readonly unknown[]>();

    for (const id of inputs(view.query)) {
      const source = view.sources.get(id);

      if (!source) {
        return yield* DatabaseError.make({ cause: `Unknown relation: ${id}` });
      }

      if (Plan in source) {
        const rows = yield* query(from, source);
        sources.set(id, rows);
      } else {
        sources.set(id, "query" in source ? yield* compute(from, source) : source.copied);
      }
    }

    const answers = new Map<string, ReadonlyMap<string, unknown>>();

    for (const name of calledFunctions(view.query)) {
      const rows = yield* query(from, view.answers.get(name)!.recorded);
      answers.set(name, new Map(rows.map(({ key, value }) => [key, value])));
    }

    const key = (name: string, input: unknown) => memoKey(view.answers.get(name)!.key, input);

    const lookup = (name: string, input: unknown) => {
      const recorded = answers.get(name)!;
      const id = key(name, input);
      return recorded.has(id) ? recorded.get(id) : pending;
    };

    const rows = yield* Effect.try({
      try: () => evaluate(view.query, sources, lookup, key),
      catch: (cause) => ViewError.make({ view: view.id, cause }),
    });

    if (!current.has(view)) {
      return rows;
    }

    // Another view must read these rows as the database will return them.
    const stored = view.schema.pipe(Schema.Array, codec);

    return yield* Schema.encodeEffect(stored)(rows).pipe(
      Effect.flatMap(Schema.decodeEffect(stored)),
      Effect.mapError((cause) => ViewError.make({ view: view.id, cause })),
    );
  });

  const reads = (from: State, stale: ReadonlySet<View<unknown>> = new Set()): Reads => {
    const rows = <A>(view: View<A>) =>
      current.has(view) && !stale.has(view)
        ? Effect.map(load(from, view), ({ rows }) => rows)
        : (compute(from, view) as Effect.Effect<readonly A[], DatabaseError | ViewError>);

    return {
      rows,
      uses: usesOf(rows),
      get: Effect.fnUntraced(function* (table, key) {
        const payload = from.get(table.id)?.rows.get(key);

        return payload === undefined ? undefined : yield* decode(table.schema, payload);
      }),
      query: (statement) => query(from, statement),
      memoKey: ({ key }, input) =>
        Effect.try({
          try: () => memoKey(key, input),
          catch: (cause) => DatabaseError.make({ cause }),
        }),
    };
  };

  const write = (to: State, stale: Set<View<unknown>>) => {
    const touch = (table: string) => {
      for (const view of installed.get(table) ?? []) {
        stale.add(view);
      }
    };

    const read = reads(to, stale);

    return Transaction.of({
      ...read,
      ...changesOf(read.rows, (view, revision) => load(to, view, revision)),
      put: Effect.fnUntraced(function* (table, row) {
        const payload = yield* Schema.encodeEffect(codec(table.schema))(row);
        // JSON has no undefined, so where a schema also allows null, an
        // undefined value reads back as null.
        const saved = yield* Schema.decodeEffect(codec(table.schema))(payload);
        to.get(table.id)!.rows.set(table.key(saved), payload);
        touch(table.id);
        return saved;
      }),
      delete: (table, key) =>
        Effect.sync(() => {
          to.get(table.id)!.rows.delete(key);
          touch(table.id);
        }),
    });
  };

  const refresh = Effect.fnUntraced(function* (to: State, stale: ReadonlySet<View<unknown>>) {
    for (const view of stale) {
      const rows = yield* compute(to, view);

      const payload = yield* Schema.encodeEffect(view.schema.pipe(Schema.Array, codec))(rows).pipe(
        DatabaseError.refail,
      );

      to.get(view.id)!.versions.push(payload);
    }
  });

  // Each call reads the state of its own time.
  const latest = <A, E>(use: (state: State) => Effect.Effect<A, E>) =>
    Effect.flatMap(SynchronizedRef.get(committed), use);

  const now: Reads = {
    get: (table, key) => latest((state) => reads(state).get(table, key)),
    query: (statement) => latest((state) => reads(state).query(statement)),
    rows: (view) => latest((state) => reads(state).rows(view)),
    uses: (view) => latest((state) => reads(state).uses(view)),
    memoKey: (...args) => latest((state) => reads(state).memoKey(...args)),
  };

  return Database.of({
    ...now,
    read: finite(now),
    ...feeds(reactivity, (view, revision) => latest((state) => load(state, view, revision))),
    define: (...definitions) =>
      SynchronizedRef.update(committed, (state) => {
        const next: State = new Map(state);
        const views = installs(definitions);

        for (const { id } of [...definitions, ...views]) {
          if (!next.has(id)) {
            next.set(id, { rows: new Map(), versions: [] });
          }
        }

        for (const view of views) {
          current.add(view);
        }

        for (const definition of definitions) {
          if (!("query" in definition)) {
            tables.set(definition.id, definition);
            installed.set(definition.id, views);
          }
        }

        return next;
      }),
    // One transaction runs at a time. It writes to its own copy, which replaces the
    // original at the end.
    transaction: <A, E>(body: Effect.Effect<A, E, Transaction>) =>
      Effect.suspend(() => {
        const stale = new Set<View<unknown>>();

        return SynchronizedRef.modifyEffect(committed, (state) => {
          const draft: State = new Map(
            Array.from(state, ([id, { rows, versions }]) => [
              id,
              { rows: new Map(rows), versions: [...versions] },
            ]),
          );

          return body.pipe(
            Effect.provideService(Transaction, write(draft, stale)),
            Effect.tap(() => refresh(draft, stale)),
            Effect.map((value) => [value, draft] as const),
          );
        }).pipe(
          Effect.ensuring(
            Effect.suspend(() => reactivity.invalidate(Array.from(stale, ({ id }) => id))),
          ),
        );
      }),
  });
});

export const layerMemory = Layer.effect(Database, makeMemory);
