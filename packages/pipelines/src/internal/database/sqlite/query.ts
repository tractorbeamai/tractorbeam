import * as Predicate from "effect/Predicate";

import {
  expressions,
  windowParts,
  windowsIn,
  type AggregateNode,
  type KeyParts,
  type Node,
  type Plan,
  type Step,
} from "../../query/query.ts";
import { encode, stringify } from "../../query/value.ts";

export type Kind = "number" | "string" | "boolean" | "json";
export type Columns = ReadonlyMap<string, Kind>;
export type Statement = { readonly sql: string; readonly columns: Columns };
type Names = {
  readonly source: (name: string) => Statement;
  readonly answers: (functionId: string, includeFailures: boolean) => string;
  readonly key: (functionId: string) => KeyParts;
};

export const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
const absent = "'undefined'";

// SQLite formats the numbers in stored values and computed memo keys identically.
export const number = (value: string) =>
  `json_quote(CASE WHEN ${value} = CAST(${value} AS INTEGER) AND abs(${value}) <= 9007199254740991
    THEN CAST(${value} AS INTEGER) ELSE ${value} END)`;

export function encodeColumn(value: string, kind: Kind): string {
  switch (kind) {
    case "number":
      return number(value);
    case "string":
      return `json_quote(${value})`;
    case "boolean":
      return `CASE ${value} WHEN 1 THEN 'true' WHEN 0 THEN 'false' ELSE 'null' END`;
    case "json":
      return value;
  }
}

// SQLite indexes a joined column only if its type matches the one it's compared
// with, and an extracted value has none.
const typed = (value: string, kind: Kind) => (kind === "string" ? `CAST(${value} AS TEXT)` : value);

export const decodeColumn = (value: string, kind: Kind) =>
  kind === "json" ? `coalesce(${value}, ${absent})` : typed(`(${value} ->> '$')`, kind);

// Balance concatenation to stay under workerd's expression depth limit on wide rows.
function concat(parts: readonly string[]): string {
  if (parts.length === 1) {
    return parts[0]!;
  }

  const middle = Math.floor(parts.length / 2);
  return `(${concat(parts.slice(0, middle))} || ${concat(parts.slice(middle))})`;
}

export function row(columns: Columns, alias: string, nullable = false) {
  return objectOf(references(columns, alias), nullable);
}

function objectOf(fields: Fields, nullable = false) {
  if (!fields.size) {
    return "'{}'";
  }

  const parts = [...fields]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, { sql, kind }]) => {
      const value = encodeColumn(sql, kind);
      const prefix = text(`,${stringify(name)}:`);

      if (kind !== "json") {
        return `${prefix} || ${value}`;
      }

      return nullable
        ? `${prefix} || coalesce(nullif(${value}, ${absent}), 'null')`
        : `CASE WHEN ${value} = ${absent} THEN '' ELSE ${prefix} || ${value} END`;
    });

  return `('{' || substr(${concat(parts)}, 2) || '}')`;
}

const field = (input: string, path: readonly string[]) =>
  `coalesce(${input} -> ${text(`$${path.map((name) => `.${stringify(name)}`).join("")}`)}, ${absent})`;

function keyText({ prefix, fields }: KeyParts, input: string) {
  const head = stringify(prefix).slice(0, -1);
  const parts = fields ? fields.map((name) => field(input, [name])) : [input];
  return concat([text(head), ...parts.flatMap((part) => ["','", part]), "']'"]);
}

// SQLite repeats a malformed JSON path in its error. RAISE only works in triggers.
const raise = (message: string) => `json_extract('{}', ${text(message)})`;
export const failure = (error: unknown) =>
  Predicate.isError(error) ? /bad JSON path: '(.*)'/.exec(error.message)?.[1] : undefined;

const finite = (op: string, sql: string) =>
  `CASE WHEN abs(${sql}) = 9e999 THEN ${raise(`${op} must produce a finite number`)} ELSE ${sql} END`;

// Only a call can withhold a value. Blobs are disjoint from every column encoding,
// including SQL NULL (a successful null). Neither marker escapes the current step.
const pending = "x'00'";
const ended = "x'01'";
type Value = { sql: string; kind: Kind; waits?: boolean };
const json = (v: Value) => encodeColumn(v.sql, v.kind);
const plain = (v: Value) => (v.kind === "json" ? `(nullif(${v.sql}, ${absent}) ->> '$')` : v.sql);
const ready = (v: Value) => `typeof(${v.sql}) <> 'blob'`;

function literal(value: Extract<Node, { literal: unknown }>["literal"]): Value {
  if (value === null) {
    return { kind: "json", sql: "'null'" };
  }

  if (typeof value === "string") {
    return { kind: "string", sql: `(${text(stringify(value))} ->> '$')` };
  }

  if (typeof value === "boolean") {
    return { kind: "boolean", sql: value ? "1" : "0" };
  }

  return { kind: "number", sql: `CAST(${text(String(value))} AS REAL)` };
}

const holds = (test: Value) =>
  test.waits && test.kind === "json"
    ? `CASE WHEN ${ready(test)} THEN ${plain(test)} END`
    : plain(test);

function given(args: readonly Value[], kind: Kind, body: string): Value {
  const waiting = args.filter((v) => v.waits);

  if (!waiting.length) {
    return { sql: body, kind };
  }

  const failed = waiting.map((v) => `${v.sql} IS ${ended}`).join(" OR ");
  const sql = `CASE WHEN ${failed} THEN ${ended} WHEN ${waiting.map(ready).join(" AND ")} THEN ${body} ELSE ${pending} END`;
  return { sql, kind, waits: true };
}

// A join names each side's columns after the side, such as `left` and `id`, until a step
// reads one. Packing a side into JSON would make every read parse its whole row.
const separator = "\u001f";

// workerd allows 100 columns in a result. A wider join packs its sides instead.
const widest = 80;

const sideOf = (columns: Columns, side: string): Columns =>
  new Map(
    [...columns]
      .filter(([name]) => name.startsWith(side + separator))
      .map(([name, kind]) => [name.slice(side.length + 1), kind]),
  );

function rowOf(columns: Columns, alias: string, prefix = ""): string {
  const names = new Set(Array.from(columns.keys(), (name) => name.split(separator)[0]!));

  return objectOf(
    new Map(
      Array.from(names, (name) => {
        const kind = columns.get(name);

        const sql = kind
          ? `${alias}.${quoted(prefix + name)}`
          : rowOf(sideOf(columns, name), alias, prefix + name + separator);

        return [name, { sql, kind: kind ?? "json" }];
      }),
    ),
  );
}

function pathOf(
  columns: Columns,
  alias: string,
  [name, ...path]: readonly string[],
  original = columns,
  prefix = "",
): Value {
  if (name === undefined) {
    return { sql: rowOf(original, alias, prefix), kind: "json" };
  }

  const kind = columns.get(name);

  if (!kind) {
    const side = sideOf(columns, name);
    return pathOf(side, alias, path, side, prefix + name + separator);
  }

  const sql = `${alias}.${quoted(prefix + name)}`;
  return path.length ? { sql: field(sql, path), kind: "json" } : { sql, kind };
}

// Values of different kinds compare as JSON.
function comparable(values: readonly Value[]) {
  const same = values.every(({ kind }) => kind === values[0]!.kind);
  return values.map((v) => (same ? v.sql : json(v)));
}

function cosine(a: string, b: string) {
  const scaled = (vector: string) =>
    `SELECT key, value / (max(abs(value)) OVER () + 0.0) AS n FROM json_each(${vector})`;

  return `CASE WHEN coalesce((SELECT max(abs(value)) FROM json_each(${a})), 0) = 0
      OR coalesce((SELECT max(abs(value)) FROM json_each(${b})), 0) = 0 THEN ${raise("cosineSimilarity needs finite nonzero vectors")}
    WHEN json_array_length(${a}) <> json_array_length(${b}) THEN ${raise("cosineSimilarity needs vectors of equal length")}
    ELSE (SELECT sum(x.n * y.n) / sqrt(sum(x.n * x.n) * sum(y.n * y.n))
      FROM (${scaled(a)}) AS x JOIN (${scaled(b)}) AS y ON x.key = y.key) END`;
}

// Bigints are decimal strings of arbitrary length. Sort negatives by decreasing
// length and digits. Native numbers and ordinary text already have SQLite order.
function order(v: Value, direction: "asc" | "desc", type: "number" | "bigint" | "string") {
  const down = direction === "desc" ? " DESC" : "";
  const value = plain(v);

  if (type === "string" || v.kind === "number") {
    return `${value}${down}`;
  }

  const negative = `(${value} LIKE '-%')`;
  const flipped = direction === "desc" ? "" : " DESC";
  return [
    `CASE WHEN typeof(${value}) <> 'text' THEN ${value} END${down}`,
    `${negative}${flipped}`,
    `CASE WHEN ${negative} THEN -length(${value}) ELSE length(${value}) END${down}`,
    `CASE WHEN ${negative} THEN NULL ELSE ${value} END${down}`,
    `${value}${flipped}`,
  ].join(", ");
}

function reduce({ op, distinct }: AggregateNode, v: Value, over = "", filter = ""): Value {
  const each = distinct && !over ? "DISTINCT " : "";

  if (op === "arrayAgg") {
    const item = `coalesce(nullif(${json(v)}, ${absent}), 'null')`;
    const sorted = over ? "" : ` ORDER BY ${item}`;
    return {
      kind: "json",
      sql: `('[' || coalesce(group_concat(${each}${item}${sorted})${filter}${over}, '') || ']')`,
    };
  }

  const count = v.kind === "json" ? `nullif(nullif(${v.sql}, 'null'), ${absent})` : v.sql;
  const input = op === "count" ? count : `CAST(${plain(v)} AS REAL)`;
  const sql = `${op}(${each}${input})${filter}${over}`;
  return { kind: "number", sql: op === "count" ? sql : finite(op, sql) };
}

type Scope = (path: readonly string[]) => Value;
type Fields = Map<string, Value>;

const projection = (fields: Fields) =>
  [...fields].map(([name, v]) => `${v.sql} AS ${quoted(name)}`).join(", ") || '1 AS "_empty"';

const columnsOf = (fields: Fields): Columns =>
  new Map([...fields].map(([name, v]) => [name, v.kind]));

const references = (columns: Columns, alias: string): Fields =>
  new Map([...columns].map(([name, kind]) => [name, { kind, sql: `${alias}.${quoted(name)}` }]));

/** The columns a reader needs. Undefined means all of them. */
export type Wanted = ReadonlySet<string> | undefined;

export const pick = (columns: Columns, wanted: Wanted): Columns =>
  wanted ? new Map([...columns].filter(([name]) => wanted.has(name))) : columns;

function operands(node: Node): readonly Node[] {
  if ("argument" in node) {
    return [node.argument];
  }

  if ("window" in node) {
    return windowParts(node);
  }

  return "args" in node ? node.args : [];
}

// Every name in these expressions that could be a column, or undefined if one of them
// reads a whole row. A nested field's name counts too, so this may find too many.
function columnsIn(nodes: readonly Node[], found = new Set<string>()): Wanted {
  for (const node of nodes) {
    if ("path" in node) {
      const last = node.path.at(-1);

      if (last === undefined || last === "left" || last === "right") {
        return undefined;
      }

      for (const name of node.path) {
        found.add(name);
      }
    } else if (!columnsIn(operands(node), found)) {
      return undefined;
    }
  }

  return found;
}

/**
 * The same plan without the columns that its reader, or an `EXISTS` inside it, ignores.
 * Only plain columns go. An expression can fail or withhold a row.
 */
export function prune(plan: Plan, wanted?: Wanted): Plan {
  const kept = Object.entries(plan.select).filter(
    ([name, node]) => !wanted || wanted.has(name) || !("path" in node),
  );

  return {
    ...plan,
    select: Object.fromEntries(kept),
    steps: plan.steps.map((step) => {
      if (!("join" in step)) {
        return step;
      }

      const tests = step.join === "exists" || step.join === "notExists";
      return { ...step, right: prune(step.right, tests ? columnsIn([step.on]) : undefined) };
    }),
  };
}

/** The columns that a plan reads from each of its sources. */
export function reads(plan: Plan, found = new Map<string, Wanted>()): ReadonlyMap<string, Wanted> {
  const { from, steps, select } = plan;

  // Comparing whole rows needs every column.
  const whole = steps.some((step) => "distinct" in step);

  const own = whole
    ? undefined
    : columnsIn([...steps.flatMap(expressions), ...Object.values(select)]);

  const others = found.get(from);
  found.set(from, found.has(from) ? own && others && new Set([...own, ...others]) : own);

  for (const step of steps) {
    if ("join" in step) {
      reads(step.right, found);
    }
  }

  return found;
}

export function compile(root: Plan, names: Names, output?: Columns): Statement {
  const steps: string[] = [];
  let used = 0;
  const fresh = () => `_tb${used++}`;

  const add = (sql: string) => {
    const name = fresh();
    steps.push(`${name} AS MATERIALIZED (${sql})`);
    return name;
  };

  const recorded = new Map<string, string>();

  // Collect a function's answers once, or SQLite would search its history for every key.
  const answers = (functionId: string, includeFailures: boolean) => {
    const id = encode([functionId, includeFailures]);

    const name =
      recorded.get(id) ?? add(`SELECT * FROM ${names.answers(functionId, includeFailures)}`);

    recorded.set(id, name);
    return name;
  };

  // Name repeated operands once. A lifted computation must retain the guard of
  // its branch, including when an earlier argument is still waiting for a call.
  function expr(root: Node, path: Scope, windows: ReadonlyMap<Node, Value>): Value {
    const bindings: string[] = [];
    let from = "";

    function bind(v: Value, guard?: string): Value {
      const name = fresh();
      const source = fresh();
      const sql = guard ? `CASE WHEN ${guard} THEN ${v.sql} END` : v.sql;

      bindings.push(
        `${source} AS MATERIALIZED (SELECT ${from ? "*, " : ""}${sql} AS ${name}${from})`,
      );

      from = ` FROM ${source}`;
      return { ...v, sql: name };
    }

    function logical(args: readonly Node[], identity: number, guard?: string): Value {
      // Plain comparisons have no calls or arithmetic to guard. SQLite can
      // evaluate these directly, including the engine's status filters.
      if (args.every(simplePredicate)) {
        const terms = args.map((arg) => plain(read(arg)));
        return { kind: "boolean", sql: `(${terms.join(identity ? " AND " : " OR ")})` };
      }

      let prior: Value = { kind: "boolean", sql: String(identity) };

      for (const arg of args) {
        const more = `(${prior.sql} IS ${identity} OR ${prior.sql} IS ${ended})`;
        const next = read(arg, guard ? `(${guard}) AND ${more}` : more);
        const bool = given([next], "boolean", plain(next));
        // A terminal failure allows a later argument to decide, but never to
        // produce the identity. A pending argument stops evaluation entirely.
        const sql = `CASE WHEN ${more} THEN CASE WHEN ${prior.sql} IS ${ended} AND ${bool.sql} IS ${identity} THEN ${ended} ELSE ${bool.sql} END ELSE ${prior.sql} END`;
        prior = bind({ sql, kind: "boolean", waits: !!(prior.waits || next.waits) }, guard);
      }

      return prior;
    }

    function call(node: Extract<Node, { argument: Node }>, guard?: string) {
      const arg = read(node.argument, guard);
      const id = "call" in node ? node.call : node.memoKey;
      const key = given([arg], "string", keyText(names.key(id), json(arg)));

      if ("memoKey" in node) {
        return key;
      }

      const k = bind(key, guard);
      const answer = `coalesce((SELECT coalesce(value, ${ended}) FROM ${answers(id, true)} WHERE key = ${k.sql}), ${pending})`;
      return bind({ ...given([k], "json", answer), waits: true }, guard);
    }

    function object({ keys, args }: Extract<Node, { keys: unknown }>, guard?: string) {
      const values = args.map((arg) => read(arg, guard));
      return given(values, "json", objectOf(new Map(keys.map((key, i) => [key, values[i]!]))));
    }

    function choose(a: Value, args: readonly Node[], branch: (test: string) => string) {
      const yes = `${plain(a)} IS 1`;
      const known = a.waits ? ready(a) : "1";
      const b = read(args[1]!, branch(`CASE WHEN ${known} THEN ${yes} END`));
      const c = read(args[2]!, branch(`CASE WHEN ${known} THEN NOT (${yes}) END`));
      const kind = b.kind === c.kind ? b.kind : "json";
      const arm = (v: Value) => (kind === v.kind ? v.sql : given([v], kind, json(v)).sql);
      const result = given([a], kind, `CASE WHEN ${yes} THEN ${arm(b)} ELSE ${arm(c)} END`);
      return { ...result, waits: !!(result.waits || b.waits || c.waits) };
    }

    function coalesce(a: Value, fallback: Node, branch: (test: string) => string): Value {
      const missing = a.kind === "json" ? `${a.sql} IN ('null', ${absent})` : `${a.sql} IS NULL`;
      const b = read(fallback, branch(missing));
      const sql = `coalesce(${given([a], "number", plain(a)).sql}, ${given([b], "number", plain(b)).sql})`;
      return { kind: "number", sql, waits: !!(a.waits || b.waits) };
    }

    function read(node: Node, guard?: string): Value {
      if ("path" in node) {
        return path(node.path);
      }

      if ("window" in node) {
        return windows.get(node)!;
      }

      if ("literal" in node) {
        return literal(node.literal);
      }

      if ("argument" in node) {
        return call(node, guard);
      }

      const branch = (test: string) => (guard ? `(${guard}) AND (${test})` : test);

      if (node.op === "and" || node.op === "or") {
        return logical(node.args, node.op === "and" ? 1 : 0, guard);
      }

      if (node.op === "object") {
        return object(node, guard);
      }

      const a = read(node.args[0]!, guard);

      if (node.op === "caseWhen") {
        return choose(a, node.args, branch);
      }

      if (node.op === "coalesce") {
        return coalesce(a, node.args[1]!, branch);
      }

      const args = [a, ...node.args.slice(1).map((arg) => read(arg, guard))];
      const result = operation(node.op, args);
      return node !== root && (result.waits || result.kind === "number")
        ? bind(result, guard)
        : result;
    }

    const result = read(root);
    return from
      ? { ...result, sql: `(WITH ${bindings.join(", ")} SELECT ${result.sql}${from})` }
      : result;
  }

  function operation(op: Extract<Node, { op: string }>["op"], args: Value[]): Value {
    const [a, b] = args as [Value, Value];
    const bool = (sql: string) => given(args, "boolean", `(${sql})`);
    const num = (sql: string) => given(args, "number", sql);
    const x = plain(a);

    switch (op) {
      case "eq":
        return bool(comparable(args).join(" IS "));
      case "inArray": {
        const [value, ...list] = comparable(args);
        // Null is in no list, but SQL gives null instead of false.
        return bool(`coalesce(${value} IN (${list.join(", ")}), 0)`);
      }
      case "gt":
        return bool(`${x} > ${plain(b)}`);
      case "lt":
        return bool(`${x} < ${plain(b)}`);
      case "lte":
        return bool(`${x} <= ${plain(b)}`);
      case "isNull":
        return bool(a.kind === "json" ? `${a.sql} IS 'null'` : `${x} IS NULL`);
      case "isNotNull":
        return bool(a.kind === "json" ? `${a.sql} NOT IN ('null', ${absent})` : `${x} IS NOT NULL`);
      case "isSome":
      case "isSuccess":
      case "isFailure":
        return bool(`nullif(${a.sql}, ${absent}) ->> '$._tag' IS ${text(op.slice(2))}`);
      case "greatest":
        return num(`max(${x}, ${plain(b)})`);
      case "ceil":
        return num(`ceil(${x})`);
      case "cosineSimilarity":
        return num(cosine(a.sql, b.sql));
      case "add":
      case "sub":
      case "mul":
      case "div": {
        const symbol = { add: "+", sub: "-", mul: "*", div: "/" }[op];
        return num(finite(op, `(CAST(${x} AS REAL) ${symbol} ${plain(b)})`));
      }
      default:
        throw new Error(`Unexpected branch: ${op}`);
    }
  }

  function query({ from, steps, select }: Plan): Statement {
    const input = names.source(from);
    let source = input.sql;
    let columns = input.columns;
    let original = columns;
    let where = "";
    const scope: Scope = (path) => pathOf(columns, "t", path, original);
    const fields = () => references(columns, "t");

    const read = (values: Fields, joins = "") =>
      `SELECT ${projection(values)} FROM ${source} AS t${joins}${where}`;

    const store = (sql: string) => {
      source = add(sql);
      where = "";
    };

    const temp = () => {
      let name = fresh();

      while (columns.has(name)) {
        name = fresh();
      }

      return name;
    };

    const windows = new Map<Node, Value & { name: string }>();
    const value = (node: Node) => expr(node, scope, windows);

    // Compare adjacent keys in the same order as the running aggregate. Ties
    // and mixed numeric domains must fail even inside an unchosen branch.
    function window(node: Extract<Node, { window: AggregateNode }>) {
      const parts = windowParts(node).map(value);
      const inputs = fields();

      for (const v of windows.values()) {
        inputs.set(v.name, v);
      }

      const refs = parts.map((v) => {
        const sql = temp();
        inputs.set(sql, v);
        return { ...v, sql };
      });

      store(read(inputs));
      const [p, o, v] = refs as [Value, Value, Value];

      const known =
        refs
          .filter((r) => r.waits)
          .map(ready)
          .join(" AND ") || "1";

      const safe = (r: Value) =>
        r.waits ? { ...r, sql: `CASE WHEN ${known} THEN ${r.sql} END` } : r;

      const by = order(safe(o), "asc", "number");
      const partition = `PARTITION BY ${known}, ${p.sql}`;
      const over = ` OVER (${partition} ORDER BY ${by} ROWS UNBOUNDED PRECEDING)`;
      const novel = temp();

      if (node.window.distinct) {
        store(
          `SELECT *, row_number() OVER (${partition}, ${v.sql} ORDER BY ${by}) AS ${novel} FROM ${source}`,
        );
      }

      const total = reduce(
        node.window,
        safe(v),
        over,
        node.window.distinct ? ` FILTER (WHERE ${novel} = 1)` : "",
      );

      const prior = `lag(${o.sql})${over}`;

      const mixed =
        o.kind === "json"
          ? `WHEN min(${o.sql} LIKE '"%') OVER (${partition}) <> max(${o.sql} LIKE '"%') OVER (${partition}) THEN ${raise("over needs comparable values for each key")}`
          : "";

      const checked = given(
        refs,
        total.kind,
        `CASE ${mixed} WHEN ${prior} = ${o.sql} THEN ${raise("over needs a unique order")} ELSE ${total.sql} END`,
      );

      const name = temp();
      store(`SELECT *, ${checked.sql} AS ${name} FROM ${source}`);
      windows.set(node, { ...checked, name, sql: `t.${name}` });
    }

    function join(step: Extract<Step, { join: string }>) {
      const right = query(step.right);

      const on = expr(
        step.on,
        ([side, ...path]) =>
          side === "left" ? pathOf(columns, "l", path) : pathOf(right.columns, "r", path),
        windows,
      );

      // SQLite can only use an index for a comparison it sees directly.
      const predicate = on.kind === "boolean" && !on.waits ? on.sql : `${holds(on)} IS 1`;

      if (step.join === "exists" || step.join === "notExists") {
        // SQLite indexes a stored relation once, but scans a subquery for every left row.
        const matches = add(right.sql);

        store(
          `SELECT ${projection(references(columns, "l"))} FROM ${source} AS l WHERE ${step.join === "notExists" ? "NOT " : ""}EXISTS (SELECT 1 FROM ${matches} AS r WHERE ${predicate})`,
        );
      } else {
        const outer = step.join === "left";
        const wide = columns.size + right.columns.size > widest;

        const side = (name: string, from: Columns, alias: string, packed: string): Fields =>
          wide || !from.size
            ? new Map([[name, { kind: "json", sql: packed }]])
            : new Map(
                Array.from(from, ([column, kind]) => {
                  const sql = `${alias}.${quoted(column)}`;
                  const present = `coalesce(nullif(${sql}, ${absent}), 'null')`;
                  const missable = outer && alias === "r" && kind === "json";
                  return [name + separator + column, { kind, sql: missable ? present : sql }];
                }),
              );

        // The left side can itself be a join, whose sides stay nested when packed.
        const pair = new Map([
          ...side("left", columns, "l", rowOf(columns, "l")),
          ...side("right", right.columns, "r", row(right.columns, "r", outer)),
        ]);

        store(
          `SELECT ${projection(pair)} FROM ${source} AS l ${step.join.toUpperCase()} JOIN (${right.sql}) AS r ON ${predicate}`,
        );

        columns = original = columnsOf(pair);
      }
    }

    function ranked(step: Extract<Step, { limit: number } | { distinctOn: Node }>) {
      const grouped = "distinctOn" in step;
      const inputs = fields();

      const key = (node: Node) => {
        const sql = temp();
        const v = value(node);
        inputs.set(sql, v);
        return { ...v, sql };
      };

      const partition = grouped ? [key(step.distinctOn)] : [];
      const keys = step.orderBy.map(({ node }) => key(node));
      store(read(inputs));
      const all = [...partition, ...keys];

      const known = all
        .filter((v) => v.waits)
        .map(ready)
        .join(" AND ");

      const mixed = keys.map((v, i) => {
        const peers = [...partition, ...keys.slice(0, i)].map((k) => k.sql);
        const over = `OVER (${peers.length ? `PARTITION BY ${peers.join(", ")}` : ""})`;
        const string = `(typeof(${plain(v)}) = 'text')`;
        return `min(${string}) ${over} <> max(${string}) ${over}`;
      });

      const by = step.orderBy
        .map(({ direction, type }, i) => order(keys[i]!, direction, type))
        .join(", ");

      const op = grouped ? "distinctOn" : "orderBy";
      const valid = temp();
      const place = temp();

      const rank = grouped
        ? `, row_number() OVER (PARTITION BY ${partition[0]!.sql} ORDER BY ${by}) AS ${place}`
        : "";

      store(`SELECT *, CASE WHEN ${mixed.join(" OR ")} THEN ${raise(`${op} needs comparable values for each key`)}
        WHEN count(*) OVER (PARTITION BY ${all.map((v) => v.sql).join(", ")}) > 1 THEN ${raise(`${op} needs a unique order`)} ELSE 1 END AS ${valid}${rank}
        FROM ${source}${known ? ` WHERE ${known}` : ""}`);

      store(
        `${read(fields())} WHERE ${valid} ${grouped ? `AND ${place} = 1` : `ORDER BY ${by} LIMIT ${step.limit}`}`,
      );
    }

    function group(step: Extract<Step, { groupBy: unknown }>) {
      const inputs = new Map<string, Value>();
      const direct = expressions(step).every((node) => "path" in node || "literal" in node);

      const input = (node: Node) => {
        const v = value(node);

        if (direct) {
          return v;
        }

        const sql = temp();
        inputs.set(sql, v);
        return { ...v, sql };
      };

      const result: Fields = new Map(Object.entries(step.groupBy).map(([k, n]) => [k, input(n)]));
      const keys = [...result.values()].map((v) => v.sql);

      for (const [name, aggregate] of Object.entries(step.aggregate)) {
        result.set(name, reduce(aggregate, input(aggregate.value)));
      }

      if (!direct) {
        store(read(inputs));
      }

      const known = [...inputs]
        .filter(([, v]) => v.waits)
        .map(([sql, v]) => ready({ ...v, sql }))
        .join(" AND ");

      const sql = `SELECT ${result.size ? projection(result) : "count(*)"} FROM ${source} AS t${where}${known ? ` WHERE ${known}` : ""}${keys.length ? ` GROUP BY ${keys.join(", ")}` : ""}`;

      columns = original = columnsOf(result);
      return sql;
    }

    function project(select: Plan["select"], last: boolean) {
      const result: Fields = new Map();
      let joins = "";
      const entries = Object.entries(select);

      const required = entries.every(
        ([, node]) => "path" in node || ("call" in node && "path" in node.argument),
      );

      for (const [name, node] of entries) {
        // A required answer filters its input by an ordinary join. Inside a
        // branch the expression decides whether the answer is needed at all.
        if (required && "call" in node) {
          const alias = fresh();
          const key = keyText(names.key(node.call), json(value(node.argument)));
          joins += ` JOIN ${answers(node.call, false)} AS ${alias} ON ${alias}.key = ${key} AND ${alias}.value IS NOT NULL`;
          result.set(name, { kind: "json", sql: `${alias}.value` });
        } else {
          result.set(name, value(node));
        }
      }

      const sql = read(result, joins);
      columns = original = columnsOf(result);

      const waiting = [...result].filter(([, v]) => v.waits);

      if (last && !waiting.length) {
        return sql;
      }

      store(sql);

      if (waiting.length) {
        where = ` WHERE ${waiting.map(([name, v]) => ready({ ...v, sql: `t.${quoted(name)}` })).join(" AND ")}`;
      }

      return read(fields());
    }

    for (const step of steps) {
      windows.clear();

      for (const node of new Set(expressions(step).flatMap(windowsIn))) {
        window(node);
      }

      if ("where" in step) {
        const predicate = holds(value(step.where));
        where += `${where ? " AND" : " WHERE"} ${predicate} IS 1`;
      } else if ("unnest" in step) {
        const items = value(step.unnest);
        const name = temp();
        store(read(fields().set(name, items)));

        const array = items.waits
          ? `CASE WHEN typeof(t.${name}) <> 'blob' THEN t.${name} END`
          : `t.${name}`;

        const result = fields().set(step.as, { kind: "json", sql: `t.${name} -> e.key` });
        store(`${read(result)}, json_each(${array}) AS e`);
        columns = columnsOf(result);
      } else if ("distinct" in step) {
        store(`SELECT DISTINCT ${projection(fields())} FROM ${source} AS t${where}`);
      } else if ("join" in step) {
        if (where) {
          store(read(fields()));
        }

        join(step);
      } else if ("groupBy" in step) {
        const sql = group(step);

        if (step === steps.at(-1) && identity(select, columns)) {
          return { sql, columns };
        }

        store(sql);
      } else if ("distinctOn" in step || "limit" in step) {
        ranked(step);
      } else {
        project(step.select, false);
      }
    }

    windows.clear();

    for (const node of new Set(Object.values(select).flatMap(windowsIn))) {
      window(node);
    }

    const sql = project(select, true);
    return { sql, columns };
  }

  const result = query(root);
  // Nested paths and call results have a JSON representation until the output
  // schema tells us which SQLite scalar to expose to the next view.
  const fields = references(result.columns, "r");
  let convert = false;

  for (const [name, kind] of output ?? []) {
    const v = fields.get(name)!;

    if (kind !== "json" && v.kind === "json") {
      fields.set(name, { sql: typed(plain(v), kind), kind });
      convert = true;
    }
  }

  const sql = convert ? `SELECT ${projection(fields)} FROM (${result.sql}) AS r` : result.sql;
  return {
    columns: columnsOf(fields),
    sql: steps.length ? `WITH ${steps.join(",\n")} ${sql}` : sql,
  };
}

// workerd allows five terms in one compound SELECT, but any number of nested ones.
function unionAll(parts: readonly string[]): string {
  if (parts.length <= 5) {
    return parts.join(" UNION ALL ");
  }

  const size = Math.ceil(parts.length / 5);

  return unionAll(
    Array.from(
      { length: Math.ceil(parts.length / size) },
      (_, i) => `SELECT * FROM (${unionAll(parts.slice(i * size, (i + 1) * size))})`,
    ),
  );
}

// Every row of each source, with its columns stored the way `columns` says.
export const union = (sources: readonly Statement[], columns: Columns): Statement => ({
  columns,
  sql: unionAll(
    sources.map((source) => {
      if (encode([...source.columns]) === encode([...columns])) {
        return `SELECT * FROM ${source.sql}`;
      }

      const fields = Array.from(columns, ([name, kind]): [string, Value] => {
        const v = { sql: `u.${quoted(name)}`, kind: source.columns.get(name)! };
        return [name, v.kind === kind ? v : { sql: kind === "json" ? json(v) : plain(v), kind }];
      });

      return `SELECT ${projection(new Map(fields))} FROM ${source.sql} AS u`;
    }),
  ),
});

function identity(select: Plan["select"], columns: Columns) {
  return (
    Object.keys(select).length === columns.size &&
    Object.entries(select).every(
      ([name, node]) =>
        "path" in node && node.path.length === 1 && node.path[0] === name && columns.has(name),
    )
  );
}

function simplePredicate(node: Node) {
  return (
    "path" in node ||
    ("op" in node &&
      ["eq", "inArray", "gt", "lt", "lte"].includes(node.op) &&
      node.args.every((arg) => "literal" in arg || "path" in arg))
  );
}
