import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import {
  type Source,
  type View,
  calledFunctions,
  Change,
  type Fields,
  inputs,
  view as makeView,
  Plan,
  type Query,
} from "../query/query.ts";
import { parse, sortKeys, stringify } from "../query/value.ts";
import {
  type Columns,
  compile,
  type Compiled,
  encodeColumn,
  extract,
  failure,
  fromCells,
  identifier,
  type Kind,
  listOf,
  nested,
  noSteps,
  number,
  pick,
  prune,
  quoted,
  reads,
  render,
  type Statement,
  type Wanted,
} from "./query.ts";
import { type Define, StorageError, Transaction, write } from "./transaction.ts";

// A query can't be computed from the stored rows, such as after an overflow. The storage
// itself still works.
// fallow-ignore-next-line unused-export -- The published declarations of other modules name it.
export class ViewError extends Schema.TaggedError<ViewError>(
  "@tractorbeam/pipelines/internal/storage/ViewError",
)("ViewError", { view: Schema.String, cause: Schema.Defect() }) {}

/**
 * A table with a column for each field of its schema, and the columns that name a row. Every
 * row has every field, so a column that can lack a value holds null.
 */
export type Table<A> = {
  readonly id: string;
  readonly schema: Schema.Schema<A>;
  readonly key: readonly string[];
  /** A column whose values, if any, are also distinct. */
  readonly unique?: string;
};

export const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

function kindOf(ast: SchemaAST.AST): Kind {
  if (SchemaAST.isUnion(ast)) {
    const kinds = new Set(ast.types.filter((type) => !SchemaAST.isNull(type)).map(kindOf));
    return kinds.size === 1 ? [...kinds][0]! : "json";
  }

  if (SchemaAST.isString(ast) || SchemaAST.isTemplateLiteral(ast)) {
    return "string";
  }

  if (SchemaAST.isNumber(ast)) {
    return "number";
  }

  if (SchemaAST.isBoolean(ast)) {
    return "boolean";
  }

  if (SchemaAST.isLiteral(ast)) {
    const kind = typeof ast.literal;

    if (kind === "string" || kind === "number" || kind === "boolean") {
      return kind;
    }
  }

  return "json";
}

// Schemas never change, and deriving a codec from one takes longer than most queries.
function memoize<K extends object, V>(derive: (key: K) => V) {
  const known = new WeakMap<K, V>();

  return (key: K) => {
    const found = known.get(key) ?? derive(key);
    known.set(key, found);
    return found;
  };
}

const columnsOf = memoize((schema: Schema.Schema<unknown>): Columns => {
  const { ast } = schema.pipe(Schema.toCodecJson, Schema.toEncoded);

  if (!SchemaAST.isObjects(ast)) {
    throw new Error("Expected a row schema");
  }

  return new Map(ast.propertySignatures.map(({ name, type }) => [String(name), kindOf(type)]));
});

// The parts of a view's SQL that depend only on its query and the columns its reader
// wants, with the last SQL made from them. The engine asks the same questions each time
// it looks for work, usually of the same sources.
type Shape = {
  readonly plan: Plan;
  readonly reads: ReadonlyMap<string, Wanted>;
  readonly columns: Columns;
  last?: { readonly from: string; readonly statement: Compiled };
};

const shapes = memoize((_query: Query<any>) => new Map<string, Shape>());

function shapeOf({ query, schema }: View<any>, wanted: Wanted) {
  const known = shapes(query);
  const key = wanted ? stringify([...wanted]) : "";
  const found = known.get(key);

  if (found) {
    return found;
  }

  const plan = prune(query[Plan], wanted);
  const columns = pick(columnsOf(schema), new Set(Object.keys(plan.select)));
  const shape: Shape = { plan, reads: reads(plan), columns };
  known.set(key, shape);
  return shape;
}

const types = { number: "REAL", string: "TEXT", boolean: "INTEGER", json: "TEXT NOT NULL" };

// Rows as SQLite holds them: one cell for each column, in the order of its schema. A cell
// of kind `json` is JSON text.
type Rows = readonly (readonly unknown[])[];

function toCells(row: object, columns: Columns, write: (value: unknown) => string) {
  return Array.from(columns, ([name, kind]) => {
    const value: unknown = Reflect.get(row, name);

    if (kind === "json") {
      return write(value);
    }

    return typeof value === "boolean" ? Number(value) : value;
  });
}

const transient = memoize((query: Query<any>) => makeView("query", query));

// Every table that a source reads, directly or through others.
function tablesOf(source: Source, found = new Set<string>(), seen = new Set<Source>()) {
  if (seen.has(source)) {
    return found;
  }

  seen.add(source);
  const view = Plan in source ? transient(source) : source;

  if ("query" in view) {
    // A view holds sources and answers that its query may not read.
    for (const name of inputs(view.query)) {
      const source = view.sources.get(name);

      if (source) {
        tablesOf(source, found, seen);
      } else {
        found.add(name);
      }
    }

    for (const name of calledFunctions(view.query)) {
      tablesOf(view.lookups.get(name)!.answers, found, seen);
    }
  }

  return found;
}

// A defined view always reads the same ones.
const relationsOf = memoize((view: View<any>) => tablesOf(view));

// Tables need no services, which Table's contract states.
const derived = memoize(
  (schema: Schema.Schema<any>) =>
    schema.pipe(Schema.toCodecJson, Schema.fromJsonString) as unknown as Schema.Codec<any, string>,
);

const jsonCodec = memoize(
  (schema: Schema.Schema<any>) =>
    Schema.toCodecJson(schema) as unknown as Schema.Codec<any, Schema.Json>,
);

const codec = <A>(schema: Schema.Schema<A>): Schema.Codec<A, string> => derived(schema);

const arrayOf = memoize((schema: Schema.Schema<any>) => Schema.Array(schema));
const rowsOf = <A>(schema: Schema.Schema<A>): Schema.Schema<readonly A[]> => arrayOf(schema);

// The changes that turn some rows into others. Counting the copies of each row matches
// duplicates one to one.
function difference(before: Rows, after: Rows) {
  const copies = new Map<string, number>();

  for (const row of before) {
    const key = stringify(row);
    copies.set(key, (copies.get(key) ?? 0) + 1);
  }

  const unmatched = (row: readonly unknown[]) => {
    const key = stringify(row);
    const left = copies.get(key) ?? 0;
    copies.set(key, Math.max(0, left - 1));
    return left === 0;
  };

  const inserted = after.filter(unmatched);
  // What no later row matched is still counted.
  const removed = before.filter((row) => !unmatched(row));

  return [
    ...removed.map((row) => ({ tag: "Remove", row })),
    ...inserted.map((row) => ({ tag: "Insert", row })),
  ];
}

// Puts a number in JSON exactly as written. TypeScript has no type for `JSON.rawJSON` yet.
const { rawJSON: rawJson } = JSON as typeof JSON & { rawJSON: (text: string) => unknown };

// SQLite's ->> turns a lone JSON surrogate into a three-byte sequence outside
// UTF-8. Read the JSON as bytes so the driver can't replace it with U+FFFD.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

function jsonText(bytes: Uint8Array) {
  let text = "";
  let start = 0;

  for (let i = bytes.indexOf(0xed); i >= 0; i = bytes.indexOf(0xed, i + 1)) {
    if (bytes[i + 1]! < 0xa0) {
      continue;
    }

    const code = 0xd000 | ((bytes[i + 1]! & 63) << 6) | (bytes[i + 2]! & 63);
    text += utf8.decode(bytes.subarray(start, i)) + `\\u${code.toString(16)}`;
    start = i + 3;
  }

  return text + utf8.decode(bytes.subarray(start));
}

// Preview a new relation with its declared columns but no stored rows.
function emptySource(columns: Columns, named: typeof identifier) {
  const fields = Array.from(columns.keys(), (name) => `NULL AS ${named(name)}`);
  return `(SELECT ${fields.join(", ")} WHERE 0)`;
}

/**
 * The queries people write. Each runs in SQLite. TypeScript only encodes rows and decodes
 * results.
 */
export const make = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, define: Define) {
  const reactivity = yield* Reactivity.make;
  const tables = new Map<string, Statement>();

  const lookup = (id: string) => {
    const table = tables.get(id);
    return table
      ? Effect.succeed(table)
      : Effect.fail(StorageError.make({ cause: `Unknown table: ${id}` }));
  };

  const current = new Map<View<unknown>, Statement>();

  // A function that writes this value's parts as JSON. SQLite writes each number, so
  // that equal values always have equal text.
  const canonical = Effect.fnUntraced(function* (value: unknown) {
    const found = new Set<number>();

    const visit = (item: unknown) => {
      if (typeof item === "number" && !Number.isSafeInteger(item)) {
        found.add(item);
      } else if (Predicate.isObjectOrArray(item)) {
        for (const child of Object.values(item)) {
          visit(child);
        }
      }
    };

    visit(value);

    const numbers = [...found];
    const texts = new Map<number, string>();

    if (numbers.length) {
      const spelled = yield* sql<{ text: string }>`SELECT
          ${sql.literal(number("CAST(value AS REAL)"))} AS text
          FROM json_each(${stringify(numbers.map(String))}) ORDER BY key`;

      for (const [index, { text }] of spelled.entries()) {
        texts.set(numbers[index]!, text);
      }
    }

    const ordered = (item: unknown): unknown => {
      if (typeof item === "number") {
        const text = texts.get(item);
        return text === undefined ? item : rawJson(text);
      }

      if (Array.isArray(item)) {
        return item.map(ordered);
      }

      return Predicate.isObject(item)
        ? sortKeys(Object.entries(item).map(([key, field]) => [key, ordered(field)] as const))
        : item;
    };

    // Encodes the whole value at once, since each use of the codec has a cost.
    return (item: unknown) => stringify(ordered(item));
  });

  // Binds one JSON array, however many values a statement has, since workerd allows
  // only 100 parameters and 100 kB of text. A stored definition has no values to bind.
  const bind = (json: string, values: string[] | undefined) => {
    if (!values) {
      return literal(json);
    }

    const index = values.indexOf(json);
    return `?1, '$[${index < 0 ? values.push(json) - 1 : index}]'`;
  };

  // Rows bound with every column in `all`, as a source with these columns.
  const listed = (rows: string, values: string[] | undefined, columns: Columns, all = columns) =>
    listOf(
      `SELECT ${extract("r.value", columns, all) || '1 AS "_empty"'} FROM json_each(${bind(rows, values)}) AS r`,
      columns,
    );

  // The rows of the defined views read since a table they read last changed. The permit
  // keeps other fibers from reading rows that a transaction might roll back.
  const computed = new Map<View<unknown>, string>();

  // A view's rows, kept if it's defined. SQLite counts every table that a statement reads
  // through its views, once for each time it does, and workerd allows 100. So each defined
  // view runs alone, over the rows of those before it.
  const compute = Effect.fnUntraced(function* (
    view: View<unknown>,
  ): Effect.fn.Return<string, StorageError | ViewError> {
    const rows = computed.get(view) ?? (yield* rowsIn(view));

    if (current.has(view)) {
      computed.set(view, rows);
    }

    return rows;
  });

  // A source as SQL, with at least the wanted columns.
  const compileSource: (
    source: Source,
    values?: string[],
    wanted?: Wanted,
  ) => Effect.Effect<Statement, StorageError | ViewError> = Effect.fnUntraced(
    function* (source, values, wanted) {
      if (Plan in source) {
        return yield* compileSource(transient(source), values, wanted);
      }

      if ("query" in source) {
        if (values && current.has(source)) {
          const rows = yield* compute(source);
          const columns = columnsOf(source.schema);
          return listed(rows, values, pick(columns, wanted), columns);
        }

        return (
          current.get(source) ??
          (yield* compileView(source, values, wanted).pipe(Effect.map(nested)))
        );
      }

      const encoded = yield* Schema.encodeEffect(source.schema.pipe(rowsOf, codec))(
        source.values,
      ).pipe(StorageError.refail);

      const rows = parse(encoded) as readonly object[];
      const write = yield* canonical(rows).pipe(StorageError.refail);
      const columns = pick(columnsOf(source.schema), wanted);
      const written = rows.map((row) => toCells(row, columns, write));
      return listed(stringify(written), values, columns);
    },
  );

  // A view's query as SQL, with everything it reads inlined or named.
  const compileView = Effect.fnUntraced(function* (
    view: View<any>,
    values?: string[],
    wanted?: Wanted,
  ): Effect.fn.Return<Compiled, StorageError | ViewError> {
    const shape = shapeOf(view, wanted);
    const { plan } = shape;
    const sources = new Map<string, Statement>();

    for (const [name, columns] of shape.reads) {
      const source = view.sources.get(name);
      const statement = yield* source ? compileSource(source, values, columns) : lookup(name);
      const read = pick(statement.columns, columns);
      const partial = statement.partial === true || read.size < statement.columns.size;
      sources.set(name, { ...statement, columns: read, partial });
    }

    // The columns matter too, since two kinds can share the same SQL.
    const from = stringify(
      Array.from(sources.values(), (s) => [s.sql, ...s.steps.keys(), ...s.columns]),
    );

    if (!view.lookups.size && shape.last?.from === from) {
      return shape.last.statement;
    }

    const answers = new Map<string, { recorded: Statement; settled: Statement }>();

    for (const name of calledFunctions(view.query)) {
      const lookup = view.lookups.get(name);

      if (!lookup) {
        return yield* StorageError.make({ cause: `Missing recorded results for ${name}` });
      }

      const found = yield* compileView(transient(lookup.answers), values);
      const value = encodeColumn("a.value", found.columns.get("value")!);

      // A recorded JSON null is an answer. Only a logical call without one has a SQL null.
      answers.set(name, {
        recorded: {
          ...found,
          sql: `(SELECT a.key, ${value} AS value FROM (${found.sql}) AS a WHERE a.succeeded)`,
        },
        settled: {
          ...found,
          sql: `(SELECT a.key, CASE WHEN a.succeeded THEN ${value} END AS value FROM (${found.sql}) AS a)`,
        },
      });
    }

    const statement = yield* Effect.try({
      try: () =>
        compile(
          plan,
          {
            source: (name) => sources.get(name)!,
            answers: (name, includeFailures) =>
              answers.get(name)![includeFailures ? "settled" : "recorded"],
            key: (name) => view.lookups.get(name)!.key,
          },
          shape.columns,
        ),
      catch: (cause) => StorageError.make({ cause }),
    });

    shape.last = { from, statement };
    return statement;
  });

  const parameters = (values: readonly string[]) => (values.length ? [`[${values.join()}]`] : []);

  // The driver would replace a lone surrogate in text, so each row comes as bytes.
  const select = (statement: string, values: readonly unknown[]) =>
    sql
      .unsafe<{ row: Uint8Array }>(statement, values)
      .pipe(Effect.map((found) => `[${found.map(({ row }) => jsonText(row)).join()}]`));

  const decode = <A>(
    schema: Schema.Schema<A>,
    value: unknown,
  ): Effect.Effect<A, Schema.SchemaError> => Schema.decodeUnknownEffect(jsonCodec(schema))(value);

  const viewErrors = (view: View<any>) =>
    Effect.mapError((cause: SqlError.SqlError) => {
      const reason = failure(cause.reason.cause);

      return reason === undefined
        ? StorageError.make({ cause })
        : ViewError.make({ view: view.id, cause: new RangeError(reason) });
    });

  const rowsIn = Effect.fnUntraced(function* (
    view: View<any>,
  ): Effect.fn.Return<string, StorageError | ViewError> {
    const values: string[] = [];
    const { steps, rows } = yield* compileView(view, values);
    const query = render({ steps, sql: rows(columnsOf(view.schema)) });
    return yield* select(query, parameters(values)).pipe(viewErrors(view));
  });

  // One read can take several statements, so no transaction may land between them. The
  // transaction itself already has the permit.
  const permit = yield* Semaphore.make(1);

  const consistent = <A, E, R>(read: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Effect.serviceOption(Transaction), (transaction) =>
      Option.isSome(transaction) ? read : permit.withPermit(read),
    );

  const listCells = (view: View<unknown>) => consistent(compute(view));

  const decodeCells = Effect.fnUntraced(function* <A>(view: View<A>, cells: readonly string[]) {
    const columns = columnsOf(view.schema);
    const rows = cells.map((row) => fromCells(parse(row) as readonly unknown[], columns));

    return yield* decode(view.schema.pipe(Schema.toType, rowsOf), rows).pipe(
      Effect.mapError((cause) => ViewError.make({ view: view.id, cause })),
    );
  });

  const toJson = (value: Schema.Json) =>
    Effect.map(canonical(value), (write) => write(value)).pipe(StorageError.refail);

  // A view id can include an entire plan.
  // Keep names short and only reuse a name when the existing view has the same
  // definition.
  const install = Effect.fnUntraced(function* (view: View<unknown>) {
    let index = current.size;
    const statement = yield* compileView(view);

    while (true) {
      const name = `tb_view_${index++}`;
      const ddl = `CREATE VIEW ${quoted(name)} AS ${render(statement)}`;

      const [found] = yield* sql<{ sql: string }>`SELECT sql FROM sqlite_master
          WHERE type IN ('table', 'view', 'index') AND name = ${name} COLLATE NOCASE`;

      if (found && found.sql !== ddl) {
        continue;
      }

      if (!found) {
        yield* sql.unsafe(ddl);
      }

      current.set(view, { columns: statement.columns, sql: quoted(name), steps: noSteps });
      break;
    }
  });

  const defineSource = (
    id: string,
    schema: Schema.Schema<any>,
    exists: boolean,
    handwritten: boolean,
  ) => {
    const columns = columnsOf(schema);

    tables.set(id, {
      sql: exists ? quoted(id) : emptySource(columns, handwritten ? quoted : identifier),
      columns,
      steps: noSteps,
      partial: true,
      handwritten,
    });
  };

  return {
    /**
     * A view's rows as SQLite holds them: a JSON array with one array of cells for each
     * row. Reading them this way decodes nothing.
     */
    listCells,
    /** Some of those rows, decoded. */
    decodeCells,
    /** This value as JSON. SQLite writes each number, so equal values have equal text. */
    toJson,
    /** Current rows, including this transaction's writes. */
    listRows: Effect.fnUntraced(function* <A>(
      source: View<A> | (Query<Fields> & { readonly schema: Schema.Schema<A> }),
    ): Effect.fn.Return<readonly A[], StorageError | ViewError> {
      const view = Plan in source ? transient(source) : source;
      const cells = yield* listCells(view);
      const rows = parse(cells) as Rows;
      const columns = columnsOf(view.schema);

      return yield* decode(
        source.schema.pipe(Schema.toType, rowsOf),
        rows.map((row) => fromCells(row, columns)),
      ).pipe(
        Effect.mapError((cause) =>
          Plan in source
            ? StorageError.make({ cause })
            : ViewError.make({ view: source.id, cause }),
        ),
      );
    }),
    /**
     * An insert of every current row, then the net changes since the last group. Reads the
     * view only when the subscriber asks for more, so a slow one skips to the latest rows
     * instead of queueing every change.
     */
    watchRows: <A>(view: View<A>): Stream.Stream<readonly Change<A>[], StorageError | ViewError> =>
      reactivity.stream([...relationsOf(view)], Effect.void).pipe(
        Stream.mapAccumEffect(
          (): Rows | undefined => undefined,
          Effect.fnUntraced(function* (seen) {
            const cells = yield* listCells(view);
            const rows = parse(cells) as Rows;
            const columns = columnsOf(view.schema);

            const changes = yield* decode(
              view.schema.pipe(Change, Schema.Array),
              difference(seen ?? [], rows).map(({ tag, row }) => ({
                _tag: tag,
                row: fromCells(row, columns),
              })),
            ).pipe(Effect.mapError((cause) => ViewError.make({ view: view.id, cause })));

            return [rows, seen === undefined || changes.length ? [changes] : []] as const;
          }),
        ),
      ),
    /** Lets queries read a table or view that hand-written SQL defines. */
    defineRelation: (id: string, schema: Schema.Schema<any>, exists: boolean) =>
      defineSource(id, schema, exists, true),
    /** Fails if the file already holds a table with other columns. */
    defineTable: Effect.fnUntraced(function* ({ id, schema, key, unique }: Table<any>) {
      const fields = Array.from(
        columnsOf(schema),
        ([name, kind]) => `${identifier(name)} ${types[kind]}`,
      );

      const constraints = [
        `PRIMARY KEY (${key.map(identifier).join(", ")})`,
        ...(unique === undefined ? [] : [`UNIQUE (${identifier(unique)})`]),
      ];

      const exists = yield* define("TABLE", id, `(${[...fields, ...constraints].join(", ")})`);
      defineSource(id, schema, exists, false);
    }),
    /** Define views after their sources. A failing query fails when it's read. */
    defineView: (view: View<unknown>) => install(view).pipe(StorageError.refail),
    /**
     * Inserts rows. One that its table can't encode is a SchemaError, so callers can tell
     * bad data from unavailable storage.
     */
    createRows: Effect.fnUntraced(function* <A>({ id, schema }: Table<A>, rows: readonly A[]) {
      const encoded = yield* Schema.encodeEffect(schema.pipe(rowsOf, codec))(rows);
      const values = parse(encoded) as readonly object[];
      const writeJson = yield* canonical(values).pipe(StorageError.refail);
      const columns = columnsOf(schema);
      const cells = stringify(values.map((row) => toCells(row, columns, writeJson)));

      yield* write(
        sql`
          INSERT INTO ${sql.literal(quoted(id))}
          SELECT ${sql.literal(extract("r.value", columns))}
          FROM json_each(${cells}) AS r ORDER BY r.key`,
        id,
      );
    }),
    /** Runs a transaction with the kept rows and subscribers that follow its writes. */
    observe: <A, E, R>(
      transact: Effect.Effect<A, E, R | Transaction>,
    ): Effect.Effect<A, E, Exclude<R, Transaction>> =>
      Effect.suspend(() => {
        const touched = new Set<string>();

        const changed = (relations: readonly string[]) => {
          for (const relation of relations) {
            touched.add(relation);
          }

          for (const view of computed.keys()) {
            const read = relationsOf(view);

            if (relations.some((relation) => read.has(relation))) {
              computed.delete(view);
            }
          }
        };

        return transact.pipe(
          Effect.provideService(Transaction, { changed }),
          // The commit can fail too, and then none of the rows read since are current.
          Effect.onError(() => Effect.sync(() => computed.clear())),
          permit.withPermit,
          // Even a transaction that failed may have landed, and subscribers check.
          Effect.ensuring(Effect.suspend(() => reactivity.invalidate([...touched]))),
        );
      }),
  };
});

export type Views = Effect.Success<ReturnType<typeof make>>;
