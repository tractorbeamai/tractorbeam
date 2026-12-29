// Generates well-typed queries as an SDK plan and an equivalent SQLite statement.
//
// A query is decoded from a list of choices. Exhausted choices read as zero and
// zero always selects the simplest option, so shrinking the list simplifies the query.
import { DatabaseSync } from "node:sqlite";

import { Fn, Inbox, Query } from "@tractorbeam/pipelines";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { encode } from "./rows.ts";

export const between = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

export function splitBatches<A>(rows: readonly A[], cuts: readonly boolean[]) {
  const batches: A[][] = [];

  for (const [index, row] of rows.entries()) {
    if (index === 0 || cuts[index]) {
      batches.push([]);
    }

    batches.at(-1)!.push(row);
  }

  return batches;
}

export const L = Inbox.make("L", {
  key: (row) => String(row.id),
  schema: Schema.Struct({
    id: Schema.Int,
    k: Schema.Int,
    v: Schema.Int,
    n: Schema.NullOr(Schema.Int),
    s: Schema.String,
    flag: Schema.Boolean,
  }),
});

export const R = Inbox.make("R", {
  schema: Schema.Struct({ id: Schema.Int, k: Schema.Int, w: Schema.Int, tag: Schema.String }),
  key: (row) => String(row.id),
});

type LRow = (typeof L.schema)["Type"];
type RRow = Omit<(typeof R.schema)["Type"], "id">;

// The right input is sent as a whole. Its position distinguishes identical join partners on replay.
export const insertRight = (rows: readonly RRow[]) =>
  R.insert(rows.map((row, id) => ({ ...row, id })));

// Queries call the declaration. Each run implements it with its own call log.
// Each crash can cost a running call or delivery one attempt, and handlers in
// `CrashSimulation` fail at most `faults` times per input, so every call can still succeed.
export const maxCrashes = 4;
export const faults = 2;
export const maxAttempts = 1 + maxCrashes + faults;

export const Double = Fn.make("Double", {
  input: Schema.Finite,
  output: Schema.Finite,
  retry: { maxAttempts },
});

export function doubling() {
  const calls: number[] = [];

  const implementation = Double.toLayer((x) =>
    Effect.sync(() => {
      calls.push(x);
      return x * 2;
    }),
  );

  return { calls, Double: implementation };
}

type Size = { readonly minLength?: number; readonly maxLength: number };

// Few distinct values make duplicates, empty groups and join matches common.
// Each left row gets its position as a unique `id` for ordered operators.
export const rows = {
  left: (size: Size) =>
    Arbitrary.array(
      Arbitrary.all({
        k: between(0, 2),
        v: between(-3, 3),
        n: Arbitrary.schema(
          Schema.Int.check(Schema.isBetween({ minimum: -2, maximum: 2 })).pipe(Schema.NullOr),
        ),
        s: Arbitrary.schema(Schema.Literals(["a", "b", ""])),
        flag: Arbitrary.schema(Schema.Boolean),
      }),
      size,
    ).pipe(Arbitrary.map((rows) => rows.map((row, id): LRow => ({ id, ...row })))),
  right: (size: Size) =>
    Arbitrary.array(
      Arbitrary.all({
        k: between(0, 3),
        w: between(-3, 3),
        tag: Arbitrary.schema(Schema.Literals(["a", "b"])),
      }),
      size,
    ),
};

export const data = { left: rows.left({ maxLength: 8 }), right: rows.right({ maxLength: 5 }) };

export const choices = Arbitrary.array(between(0, 65535), { minLength: 30, maxLength: 80 });

type Kind = "num" | "str" | "bool";

// `path` addresses the column in the SDK row, `ref` in the current SQL scope.
type Column = {
  readonly name: string;
  readonly path: readonly string[];
  readonly ref: string;
  readonly kind: Kind;
  readonly nullable: boolean;
  readonly unique: boolean;
};

type Term = {
  readonly kind: Kind;
  readonly nullable: boolean;
  readonly unique: boolean;
  readonly sdk: (root: any) => any;
  readonly sql: string;
  readonly text: string;
};

export class Choices {
  #next = 0;
  readonly values: readonly number[];

  constructor(values: readonly number[]) {
    this.values = values;
  }

  get done() {
    return this.#next >= this.values.length;
  }

  pick(n: number) {
    return n <= 1 ? 0 : (this.values[this.#next++] ?? 0) % n;
  }

  item<A>(items: readonly A[]) {
    return items[this.pick(items.length)]!;
  }
}

const column = (c: Column): Term => ({
  kind: c.kind,
  nullable: c.nullable,
  unique: c.unique,
  sdk: (root) => c.path.reduce((value, key) => value[key], root),
  sql: c.ref,
  text: c.path.join("."),
});

const literal = (value: number | string): Term => ({
  kind: typeof value === "number" ? "num" : "str",
  nullable: false,
  unique: false,
  sdk: () => value,
  sql: typeof value === "number" ? `(${value})` : `'${value}'`,
  text: typeof value === "number" ? String(value) : `"${value}"`,
});

const call = (
  kind: Kind,
  name: string,
  args: readonly Term[],
  sdk: (...values: any[]) => any,
  sql: string,
  nullable = false,
): Term => ({
  kind,
  nullable,
  unique: false,
  sdk: (root) => sdk(...args.map((arg) => arg.sdk(root))),
  sql,
  text: `${name}(${args.map((arg) => arg.text).join(", ")})`,
});

const reductions: Record<"count" | "sum" | "min" | "max" | "avg", (value: any) => any> = {
  count: Query.count,
  sum: Query.sum,
  min: Query.min,
  max: Query.max,
  avg: Query.avg,
};

class Terms {
  readonly c: Choices;
  readonly cols: readonly Column[];

  constructor(c: Choices, cols: readonly Column[]) {
    this.c = c;
    this.cols = cols;
  }

  columns(kind: Kind, nullable: boolean) {
    return this.cols.filter((col) => col.kind === kind && col.nullable === nullable);
  }

  // Never a bare literal: the SDK only accepts literals as right operands.
  num(depth: number): Term {
    const columns = this.columns("num", false);
    const option = depth <= 0 ? 0 : this.c.pick(9);

    if (option === 0 && columns.length) {
      return column(this.c.item(columns));
    }

    // Every stage has a number, though it may be nullable.
    if (option === 0) {
      const x = column(this.c.item(this.columns("num", true)));
      return call("num", "coalesce", [x, literal(0)], Query.coalesce, `COALESCE(${x.sql}, 0)`);
    }

    const a = () => this.num(depth - 1);
    const b = () => this.operand(depth - 1);

    switch (option) {
      case 1: {
        const [x, y] = [a(), b()];
        return call("num", "add", [x, y], Query.add, `(${x.sql} + ${y.sql})`);
      }
      case 2: {
        const [x, y] = [a(), b()];
        return call("num", "sub", [x, y], Query.sub, `(${x.sql} - ${y.sql})`);
      }
      case 3: {
        const [x, y] = [a(), b()];
        return call("num", "mul", [x, y], Query.mul, `(${x.sql} * ${y.sql})`);
      }
      case 4: {
        const [x, y] = [a(), b()];
        return call("num", "greatest", [x, y], Query.greatest, `MAX(${x.sql}, ${y.sql})`);
      }
      case 5: {
        const x = a();
        return call("num", "ceil", [x], Query.ceil, `CEIL(${x.sql})`);
      }
      case 6: {
        const [x, y] = [this.nullable(depth - 1), b()];
        return call("num", "coalesce", [x, y], Query.coalesce, `COALESCE(${x.sql}, ${y.sql})`);
      }
      case 7:
        return this.caseWhen(this.bool(depth - 1), b(), b());
      default: {
        const x = a();
        return call("num", "Double.call", [x], Double.call, `(${x.sql} * 2)`);
      }
    }
  }

  operand(depth: number) {
    return this.c.pick(2) ? literal(this.c.pick(6) - 2) : this.num(depth);
  }

  nullable(depth: number): Term {
    const columns = this.columns("num", true);

    if (columns.length && !this.c.pick(2)) {
      return column(this.c.item(columns));
    }

    if (this.c.pick(2)) {
      return this.caseWhen(this.bool(depth - 1), this.operand(depth - 1), null);
    }

    const [x, y] = [this.num(depth - 1), this.operand(depth - 1)];
    return call("num", "div", [x, y], Query.div, `(CAST(${x.sql} AS REAL) / ${y.sql})`, true);
  }

  caseWhen(test: Term, value: Term, other: Term | null): Term {
    return {
      kind: "num",
      nullable: other === null,
      unique: false,
      sdk: (root) => Query.caseWhen(test.sdk(root), value.sdk(root)).else(other?.sdk(root) ?? null),
      sql: `(CASE WHEN ${test.sql} THEN ${value.sql} ELSE ${other?.sql ?? "NULL"} END)`,
      text: `caseWhen(${test.text}, ${value.text}).else(${other?.text ?? "null"})`,
    };
  }

  // SQL gives null for a null outside the list, where the SDK gives false.
  inArray(depth: number): Term {
    const x = this.c.pick(2) ? this.nullable(depth) : this.num(depth);
    const values = Array.from({ length: this.c.pick(4) }, () => this.c.pick(6) - 2);

    return {
      kind: "bool",
      nullable: false,
      unique: false,
      sdk: (root) => Query.inArray(x.sdk(root), values),
      sql: `COALESCE(${x.sql} IN (${values.join(", ")}), 0)`,
      text: `inArray(${x.text}, [${values.join(", ")}])`,
    };
  }

  isNotNull(): Term {
    const x = column(this.c.item(this.cols));
    return call("bool", "isNotNull", [x], Query.isNotNull, `(${x.sql} IS NOT NULL)`);
  }

  bool(depth: number): Term {
    const flags = this.columns("bool", false);
    const strings = this.columns("str", false);
    const option = depth <= 0 ? 0 : this.c.pick(9);

    const compare = (name: string, op: string, fn: (a: any, b: any) => any) => {
      const [x, y] = [this.num(depth - 1), this.operand(depth - 1)];
      return call("bool", name, [x, y], fn, `(${x.sql} ${op} ${y.sql})`);
    };

    switch (option) {
      case 0:
        return flags.length ? column(this.c.item(flags)) : compare("eq", "=", Query.eq);
      case 1:
        return compare("eq", "=", Query.eq);
      case 2:
        return compare("gt", ">", Query.gt);
      case 3:
        return compare("lt", "<", Query.lt);
      case 4:
        return compare("lte", "<=", Query.lte);
      case 5: {
        if (!strings.length) {
          return compare("eq", "=", Query.eq);
        }

        const x = column(this.c.item(strings));

        const y = this.c.pick(2)
          ? literal(this.c.item(["a", "b", ""]))
          : column(this.c.item(strings));

        return call("bool", "eq", [x, y], Query.eq, `(${x.sql} = ${y.sql})`);
      }
      case 6: {
        const [x, y] = [this.bool(depth - 1), this.bool(depth - 1)];
        return call("bool", "and", [x, y], Query.and, `(${x.sql} AND ${y.sql})`);
      }
      case 7:
        return this.inArray(depth - 1);
      default:
        return this.isNotNull();
    }
  }

  // Any expression a projection, group key or count can hold.
  any(depth: number): Term {
    switch (this.c.pick(5)) {
      case 0:
        return this.num(depth);
      case 1:
        return this.bool(depth);
      case 2:
        return this.nullable(depth);
      default:
        return column(this.c.item(this.cols));
    }
  }

  // Aggregates accept nullable numbers. `count` accepts any value.
  aggregate(window: boolean) {
    const op = this.c.item(["count", "sum", "min", "max", "avg"] as const);
    const bare = op === "count" && !this.c.pick(2);
    const numeric = () => (this.c.pick(2) ? this.nullable(1) : this.num(1));
    const arg = op === "count" ? this.any(1) : numeric();
    // SQLite rejects DISTINCT in window functions.
    const distinct = !window && !bare && this.c.pick(3) === 1;
    const fn = reductions[op];
    const shown = distinct ? `distinct(${arg.text})` : arg.text;

    return {
      kind: "num" as const,
      nullable: op !== "count",
      sdk: (root: any) => {
        if (bare) {
          return Query.count();
        }

        const value = arg.sdk(root);
        return fn(distinct ? Query.distinct(value) : value);
      },
      sql: `${op.toUpperCase()}(${bare ? "*" : `${distinct ? "DISTINCT " : ""}${arg.sql}`})`,
      text: `${op}(${bare ? "" : shown})`,
    };
  }

  // Running aggregates need a unique order within each partition.
  window(order: Column): Term {
    const metric = this.aggregate(true);
    const partition = this.c.pick(2) ? this.any(0) : undefined;
    const by = column(order);
    const over = `${partition ? `PARTITION BY ${partition.sql} ` : ""}ORDER BY ${by.sql}`;

    return {
      kind: "num",
      nullable: metric.nullable,
      unique: false,
      sdk: (root) =>
        metric.sdk(root).over({
          orderBy: by.sdk(root),
          ...(partition && { partitionBy: partition.sdk(root) }),
        }),
      sql: `${metric.sql} OVER (${over} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)`,
      text: `${metric.text}.over({ orderBy: ${by.text}${partition ? `, partitionBy: ${partition.text}` : ""} })`,
    };
  }
}

const quote = (name: string) => `"${name}"`;

const scope = (cols: readonly Column[], alias: string) =>
  cols.map((col) => ({ ...col, ref: `${alias}.${quote(col.name)}` }));

const rColumns: Column[] = [
  { name: "k", path: ["k"], ref: "", kind: "num", nullable: false, unique: false },
  { name: "w", path: ["w"], ref: "", kind: "num", nullable: false, unique: false },
  { name: "tag", path: ["tag"], ref: "", kind: "str", nullable: false, unique: false },
];

const lColumns: Column[] = [
  { name: "id", path: ["id"], ref: "", kind: "num", nullable: false, unique: true },
  { name: "k", path: ["k"], ref: "", kind: "num", nullable: false, unique: false },
  { name: "v", path: ["v"], ref: "", kind: "num", nullable: false, unique: false },
  { name: "n", path: ["n"], ref: "", kind: "num", nullable: true, unique: false },
  { name: "s", path: ["s"], ref: "", kind: "str", nullable: false, unique: false },
  { name: "flag", path: ["flag"], ref: "", kind: "bool", nullable: false, unique: false },
];

type Generated = {
  readonly query: Query.Query<any>;
  readonly sql: string;
  readonly text: string;
  readonly columns: readonly { readonly name: string; readonly kind: Kind }[];
};

export function generate(values: readonly number[]): Generated {
  const c = new Choices(values);
  let source: any = L;
  let sql = `SELECT * FROM "L"`;
  let cols = lColumns;
  const lines: string[] = [];
  let joins = 0;
  const stages = 1 + c.pick(3);

  for (let stage = 0; stage < stages; stage++) {
    let rows: any = Query.from(source);
    let text = `Query.from(${stage ? `q${stage - 1}` : "L"})`;

    for (let steps = c.pick(4); steps > 0; steps--) {
      const terms = new Terms(c, scope(cols, "t"));
      const unique = cols.filter((col) => col.unique);
      const kind = c.pick(7);

      if (kind === 0) {
        const test = terms.bool(2);
        rows = rows.where((row: any) => test.sdk(row));
        sql = `SELECT * FROM (${sql}) AS t WHERE ${test.sql}`;
        text += `\n  .where((r) => ${test.text})`;
      } else if (kind === 6 && unique.length) {
        const group = c.pick(2) ? terms.columns("str", false)[0] : undefined;
        const key = group ? column({ ...group, ref: `t.${quote(group.name)}` }) : terms.num(1);
        const order = column(scope(unique, "t")[0]!);
        const direction = c.item(["desc", "asc"] as const);
        const ordered = direction === "desc" ? Query.desc : Query.asc;

        rows = rows.distinctOn(
          (row: any) => key.sdk(row),
          (row: any) => [ordered(order.sdk(row))],
        );

        const names = cols.map((col) => quote(col.name)).join(", ");
        sql = `SELECT ${names} FROM (SELECT t.*, ROW_NUMBER() OVER (PARTITION BY ${key.sql} ORDER BY ${order.sql} ${direction.toUpperCase()}) AS "rn" FROM (${sql}) AS t) WHERE "rn" = 1`;
        text += `\n  .distinctOn((r) => ${key.text}, (r) => [${direction}(${order.text})])`;
      } else if (kind >= 1 && kind <= 5 && joins < 2) {
        joins++;

        const join = (["join", "leftJoin", "whereExists", "whereNotExists", "crossJoin"] as const)[
          kind - 1
        ]!;

        const left = cols.map((col) => ({ ...col, path: ["left", ...col.path] }));
        const right = rColumns.map((col) => ({ ...col, path: ["right", ...col.path] }));
        const on = new Terms(c, [...scope(left, "t"), ...scope(right, "r")]);
        const leftNumbers = on.columns("num", false).filter((col) => col.path[0] === "left");
        const key = on.cols.find((col) => col.ref === `r."k"`)!;

        // Usually an equi-join on the right key, which matches often.
        const equi = leftNumbers.length && c.pick(3) !== 2 ? c.item(leftNumbers) : undefined;

        const test = equi
          ? call("bool", "eq", [column(equi), column(key)], Query.eq, `(${equi.ref} = ${key.ref})`)
          : on.bool(2);

        const condition = test.sql;
        const keep = scope(cols, "t");

        if (join === "whereExists" || join === "whereNotExists") {
          rows = rows[join](R, (l: any, r: any) => test.sdk({ left: l, right: r }));
          sql = `SELECT * FROM (${sql}) AS t WHERE ${join === "whereNotExists" ? "NOT " : ""}EXISTS (SELECT 1 FROM "R" AS r WHERE ${condition})`;
          text += `\n  .${join}(R, (left, right) => ${test.text})`;
        } else {
          rows =
            join === "crossJoin"
              ? rows.crossJoin(R)
              : rows[join](R, (l: any, r: any) => test.sdk({ left: l, right: r }));

          const outer = join === "leftJoin";

          const list = [
            ...keep.map((col) => `${col.ref} AS ${quote(`left__${col.name}`)}`),
            ...rColumns.map((col) => `r.${quote(col.name)} AS ${quote(`right__${col.name}`)}`),
          ].join(", ");

          const clause =
            join === "crossJoin"
              ? `CROSS JOIN "R" AS r`
              : `${outer ? "LEFT JOIN" : "JOIN"} "R" AS r ON ${condition}`;

          sql = `SELECT ${list} FROM (${sql}) AS t ${clause}`;
          text += `\n  .${join}(R${join === "crossJoin" ? "" : `, (left, right) => ${test.text}`})`;

          cols = [
            ...cols.map((col) => ({
              ...col,
              name: `left__${col.name}`,
              path: ["left", ...col.path],
              unique: false,
            })),
            ...rColumns.map((col) => ({
              ...col,
              name: `right__${col.name}`,
              path: ["right", ...col.path],
              nullable: outer,
            })),
          ];
        }
      }
    }

    const terms = new Terms(c, scope(cols, "t"));
    const end = c.pick(3);

    if (end === 2) {
      const keys = Array.from({ length: c.pick(3) }, (_, i) => ({
        name: `g${stage}_${i}`,
        term: terms.any(1),
      }));

      const metrics = Array.from({ length: 1 + c.pick(2) }, (_, i) => ({
        name: `m${stage}_${i}`,
        metric: terms.aggregate(false),
      }));

      const build = (row: any) =>
        Object.fromEntries(metrics.map(({ name, metric }) => [name, metric.sdk(row)]));

      source = keys.length
        ? rows
            .groupBy((row: any) =>
              Object.fromEntries(keys.map(({ name, term }) => [name, term.sdk(row)])),
            )
            .aggregate(build)
        : rows.aggregate(build);

      const list = [
        ...keys.map(({ name, term }) => `${term.sql} AS ${quote(name)}`),
        ...metrics.map(({ name, metric }) => `${metric.sql} AS ${quote(name)}`),
      ].join(", ");

      const groupBy = keys.length ? ` GROUP BY ${keys.map(({ term }) => term.sql).join(", ")}` : "";
      sql = `SELECT ${list} FROM (${sql}) AS t${groupBy}`;

      const keyText = keys.map(({ name, term }) => `${name}: ${term.text}`).join(", ");
      const metricText = metrics.map(({ name, metric }) => `${name}: ${metric.text}`).join(", ");
      text += keys.length ? `\n  .groupBy((r) => ({ ${keyText} }))` : "";
      text += `\n  .aggregate((r) => ({ ${metricText} }))`;

      cols = [
        ...keys.map(({ name, term }) => ({
          name,
          path: [name],
          ref: "",
          kind: term.kind,
          nullable: term.nullable,
          unique: false,
        })),
        ...metrics.map(({ name, metric }) => ({
          name,
          path: [name],
          ref: "",
          kind: metric.kind,
          nullable: metric.nullable,
          unique: false,
        })),
      ];
    } else {
      const unique = scope(
        cols.filter((col) => col.unique),
        "t",
      );

      const outputs = Array.from({ length: 1 + c.pick(3) }, (_, i) => ({
        name: `c${stage}_${i}`,
        term: unique.length && c.pick(4) === 3 ? terms.window(unique[0]!) : terms.any(2),
      }));

      if (!outputs.some(({ term }) => term.kind === "num")) {
        outputs.push({ name: `c${stage}_n`, term: terms.num(0) });
      }

      const selected = rows.select((row: any) =>
        Object.fromEntries(outputs.map(({ name, term }) => [name, term.sdk(row)])),
      );

      source = end === 1 ? selected.distinct() : selected;
      const list = outputs.map(({ name, term }) => `${term.sql} AS ${quote(name)}`).join(", ");
      sql = `SELECT ${end === 1 ? "DISTINCT " : ""}${list} FROM (${sql}) AS t`;
      const outputText = outputs.map(({ name, term }) => `${name}: ${term.text}`).join(", ");
      text += `\n  .select((r) => ({ ${outputText} }))${end === 1 ? ".distinct()" : ""}`;

      cols = outputs.map(({ name, term }) => ({
        name,
        path: [name],
        ref: "",
        kind: term.kind,
        nullable: term.nullable,
        // Filtering and DISTINCT keep a unique column unique. Joins do not.
        unique: term.unique,
      }));
    }

    lines.push(`const q${stage} = ${text}`);
  }

  return {
    query: source,
    sql,
    text: lines.join("\n"),
    columns: cols.map(({ name, kind }) => ({ name, kind })),
  };
}

// SQLite returns booleans as integers. Round to tolerate summation order.
// Negative zero shares the identity of zero.
export function normalize(rows: readonly Record<string, unknown>[], columns: Generated["columns"]) {
  const cell = (value: unknown, kind: Kind) => {
    if (value === null || value === undefined) {
      return null;
    }

    if (kind === "bool") {
      return value === true || value === 1;
    }

    if (typeof value !== "number") {
      return value;
    }

    // Floating-point sums that cancel leave a residue that depends on how each engine adds.
    return Math.abs(value) < 1e-12 ? 0 : Number(value.toPrecision(12));
  };

  return rows
    .map((row) => encode(columns.map(({ name, kind }) => cell(row[name], kind))))
    .toSorted();
}

export function sqlite(sql: string, left: readonly LRow[], right: readonly RRow[]) {
  const db = new DatabaseSync(":memory:");

  try {
    db.exec(`CREATE TABLE "L" (id INTEGER, k INTEGER, v INTEGER, n INTEGER, s TEXT, flag INTEGER);
      CREATE TABLE "R" (k INTEGER, w INTEGER, tag TEXT);`);

    const insertL = db.prepare(`INSERT INTO "L" VALUES (?, ?, ?, ?, ?, ?)`);
    const insertR = db.prepare(`INSERT INTO "R" VALUES (?, ?, ?)`);

    for (const row of left) {
      insertL.run(row.id, row.k, row.v, row.n, row.s, row.flag ? 1 : 0);
    }

    for (const row of right) {
      insertR.run(row.k, row.w, row.tag);
    }

    return db.prepare(sql).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}
