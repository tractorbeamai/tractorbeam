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
import { encode, parse, stringify } from "../../query/value.ts";

export type Kind = "number" | "string" | "boolean" | "json";
export type Columns = ReadonlyMap<string, Kind>;
// Each step's definition, by name.
type Steps = ReadonlyMap<string, string>;

// A query and the steps it reads, each after those it reads itself. A step's name comes
// from its SQL, so queries combined into one statement compute a step they share once.
export type Statement = {
  readonly sql: string;
  readonly columns: Columns;
  readonly steps: Steps;
  /** Whether the SQL also has columns that aren't listed, such as a table's key. */
  readonly partial?: boolean;
};

export const noSteps: Steps = new Map();

export const stepsOf = (statements: readonly Statement[]): Steps =>
  new Map(statements.flatMap(({ steps }) => [...steps]));

export const render = ({ sql, steps }: Pick<Statement, "sql" | "steps">) =>
  steps.size
    ? `WITH ${Array.from(steps, ([name, step]) => `${name} AS ${step}`).join(",\n")} ${sql}`
    : sql;

// 53 bits of a string (cyrb53). Installed views need the same names after a restart.
function digest(value: string) {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;

  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }

  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/** Names a query, so that everything that reads it in one statement shares its rows. */
function stepOf(sql: string, columns: Columns, steps = noSteps): Statement {
  const known = copied(sql);

  if (known) {
    return { sql: known, columns, steps };
  }

  const name = `_tb_${digest(sql)}`;
  return { sql: name, columns, steps: new Map([...steps, [name, `MATERIALIZED (${sql})`]]) };
}

/**
 * Names rows that can't fail to be read. SQLite copies them only if a statement reads
 * them twice. Otherwise it filters them as it reads them.
 */
export function listOf(sql: string, columns: Columns): Statement {
  const name = `_tb_${digest(sql)}`;
  return { sql: name, columns, steps: new Map([[name, `(${sql})`]]) };
}

/** The same rows as a table, which SQLite can index to look one up. */
export function stored(statement: Statement): Statement {
  const { sql, columns, steps } = statement;
  const step = steps.get(sql);

  if (!step) {
    return stepOf(selectAll(sql), columns, steps);
  }

  return step.startsWith("(")
    ? { ...statement, steps: new Map([...steps, [sql, `MATERIALIZED ${step}`]]) }
    : statement;
}

// The step whose rows this query only copies.
const copied = (sql: string) => /^SELECT \* FROM (_tb_[0-9a-z]+)$/.exec(sql)?.[1];

/** A query as something to select from. */
export const subquery = (sql: string) => copied(sql) ?? `(${sql})`;

type Names = {
  readonly source: (name: string) => Statement;
  readonly answers: (functionId: string, includeFailures: boolean) => Statement;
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

/** These columns of rows written as `cells`, whose JSON arrays hold every column in `all`. */
export function extract(payload: string, columns: Columns, all = columns) {
  const names = [...all.keys()];

  return Array.from(
    columns,
    ([name, kind]) => `${typed(`${payload} ->> ${names.indexOf(name)}`, kind)} AS ${quoted(name)}`,
  ).join(", ");
}

// SQLite remembers which text came from a JSON function, and would nest that in the array.
const cell = ({ sql, kind }: Pick<Value, "sql" | "kind">) =>
  kind === "json" ? `${sql} || ''` : sql;

/** A row as a JSON array of its columns, each just as SQLite holds it. */
export const cells = (columns: Columns, alias: string) =>
  `json_array(${Array.from(references(columns, alias).values(), cell).join(", ")})`;

/** A row read as `cells`, as the JSON value that its schema decodes. */
export const fromCells = (row: readonly unknown[], columns: Columns) =>
  Object.fromEntries(
    Array.from(columns).flatMap(([name, kind], i) => {
      const cell = row[i];

      if (kind === "json") {
        return cell === "undefined" ? [] : [[name, parse(String(cell))]];
      }

      return [[name, kind === "boolean" && cell !== null ? cell === 1 : cell]];
    }),
  );

// Balance concatenation to stay under workerd's expression depth limit on wide rows.
function concat(parts: readonly string[]): string {
  if (parts.length === 1) {
    return parts[0]!;
  }

  const middle = Math.floor(parts.length / 2);
  return `(${concat(parts.slice(0, middle))} || ${concat(parts.slice(middle))})`;
}

function objectOf(fields: Fields, nullable = false) {
  const sorted = [...fields].sort(([a], [b]) => (a < b ? -1 : 1));
  const first = sorted[0]?.[1];

  if (!first) {
    return "'{}'";
  }

  const optional = (v: Value) => v.kind === "json" && !nullable && v.json === undefined;
  const head = optional(first) ? "," : "{";

  const parts = sorted.map(([name, v], i) => {
    const prefix = text(`${i ? "," : head}${stringify(name)}:`);

    if (optional(v)) {
      return `CASE WHEN ${v.sql} = ${absent} THEN '' ELSE ${prefix} || ${v.sql} END`;
    }

    const value =
      v.kind === "json" && v.json === undefined
        ? `coalesce(nullif(${json(v)}, ${absent}), 'null')`
        : json(v);

    return `${prefix} || ${value}`;
  });

  // Only an optional first field can leave a comma behind.
  return optional(first)
    ? `('{' || substr(${concat(parts)}, 2) || '}')`
    : concat([...parts, "'}'"]);
}

const pathText = (path: readonly string[]) =>
  text(`$${path.map((name) => `.${stringify(name)}`).join("")}`);

const field = (input: string, path: readonly string[]) =>
  `coalesce(${input} -> ${pathText(path)}, ${absent})`;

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

function arithmetic(op: "add" | "sub" | "mul" | "div", a: string, b: string) {
  const symbol = { add: "+", sub: "-", mul: "*", div: "/" }[op];
  // One real operand makes the result real.
  const real = [a, b].some((sql) => /^-?\d+\.0$/.test(sql));
  return `(${real ? a : `CAST(${a} AS REAL)`} ${symbol} ${b})`;
}

// Only a call can withhold a value. Blobs are disjoint from every column encoding,
// including SQL NULL (a successful null). Neither marker escapes the current step.
const pending = "x'00'";
const ended = "x'01'";
type Value = {
  sql: string;
  kind: Kind;
  waits?: boolean;
  /** The same value as JSON, if that is a constant. */
  json?: string;
  /** Where a field of a JSON column is, to read it without its JSON. */
  field?: { readonly input: string; readonly path: readonly string[] };
};

// The value once a step or a name holds it, so its SQL is only a reference.
const moved = ({ kind, waits }: Value, sql: string): Value =>
  waits ? { sql, kind, waits } : { sql, kind };

const json = (v: Value) => v.json ?? encodeColumn(v.sql, v.kind);

// A part of a JSON value as SQL, or null.
const part = (v: Value, path: readonly string[] = []) =>
  v.field
    ? `(${v.field.input} ->> ${pathText([...v.field.path, ...path])})`
    : `(nullif(${v.sql}, ${absent}) ->> ${pathText(path)})`;

const plain = (v: Value) => (v.kind === "json" ? part(v) : v.sql);
const ready = (v: Value) => `typeof(${v.sql}) <> 'blob'`;

function literal(value: Extract<Node, { literal: unknown }>["literal"]): Value {
  if (value === null) {
    return { kind: "json", sql: "'null'" };
  }

  if (typeof value === "string") {
    // SQL text can't spell every string.
    const plain = /^[ -~]*$/.test(value);
    return plain
      ? { kind: "string", sql: text(value), json: text(stringify(value)) }
      : { kind: "string", sql: `(${text(stringify(value))} ->> '$')` };
  }

  if (typeof value === "boolean") {
    return { kind: "boolean", sql: value ? "1" : "0" };
  }

  return {
    kind: "number",
    sql: Number.isSafeInteger(value) ? `${value}.0` : `CAST(${text(String(value))} AS REAL)`,
  };
}

const holds = (test: Value) =>
  test.waits && test.kind === "json"
    ? `CASE WHEN ${ready(test)} THEN ${plain(test)} END`
    : plain(test);

// SQLite can only use an index for a comparison it sees directly.
const condition = (test: Value) =>
  test.kind === "boolean" && !test.waits ? test.sql : `${holds(test)} IS 1`;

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

const sideOf = <A>(columns: ReadonlyMap<string, A>, side: string): Map<string, A> =>
  new Map(
    [...columns]
      .filter(([name]) => name.startsWith(side + separator))
      .map(([name, value]) => [name.slice(side.length + 1), value]),
  );

function rowOf(fields: Fields): string {
  const names = new Set(Array.from(fields.keys(), (name) => name.split(separator)[0]!));

  return objectOf(
    new Map(
      Array.from(names, (name) => [
        name,
        fields.get(name) ?? { sql: rowOf(sideOf(fields, name)), kind: "json" },
      ]),
    ),
  );
}

function pathOf(fields: Fields, [name, ...path]: readonly string[], whole = fields): Value {
  if (name === undefined) {
    return { sql: rowOf(whole), kind: "json" };
  }

  const value = fields.get(name);

  if (!value) {
    return pathOf(sideOf(fields, name), path);
  }

  return path.length
    ? { sql: field(value.sql, path), kind: "json", field: { input: value.sql, path } }
    : value;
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
  const total = op === "sum" || op === "avg";
  const operand = total ? `CAST(${plain(v)} AS REAL)` : plain(v);
  const input = op === "count" ? count : operand;
  const sql = `${op}(${each}${input})${filter}${over}`;
  return { kind: "number", sql: total ? finite(op, sql) : sql };
}

type Scope = (path: readonly string[]) => Value;
type Fields = Map<string, Value>;

// `held` names every column of `t`, in order, if they are known.
function projection(fields: Fields, held: readonly string[] = []) {
  const entries = [...fields];

  const whole =
    held.length > 0 &&
    held.every((name, i) => {
      const entry = entries[i];
      return entry?.[0] === name && entry[1].sql === `t.${quoted(name)}`;
    });

  const rest = whole ? entries.slice(held.length) : entries;
  const listed = rest.map(([name, v]) => `${v.sql} AS ${quoted(name)}`);
  return [...(whole ? ["t.*"] : []), ...listed].join(", ") || '1 AS "_empty"';
}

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
 * The same plan without the columns that nothing reads: not its reader, a later step or
 * an `EXISTS`. Only plain columns go. An expression can fail or withhold a row.
 */
export function prune(plan: Plan, wanted?: Wanted): Plan {
  const keep = (select: Plan["select"], needed: Wanted) =>
    Object.fromEntries(
      Object.entries(select).filter(
        ([name, node]) => !needed || needed.has(name) || !("path" in node),
      ),
    );

  const select = keep(plan.select, wanted);
  let needed = columnsIn(Object.values(select));

  // From the last step to the first, since each needs what those after it read.
  const steps = plan.steps.toReversed().map((step): Step => {
    if ("select" in step) {
      const kept = keep(step.select, needed);
      needed = columnsIn(Object.values(kept));
      return { select: kept };
    }

    // Comparing whole rows needs every column.
    if ("distinct" in step) {
      needed = undefined;
      return step;
    }

    const own = columnsIn(expressions(step));

    if ("groupBy" in step) {
      needed = own;
      return step;
    }

    needed = needed && own && new Set([...needed, ...own]);

    if (!("join" in step)) {
      return step;
    }

    const tests = step.join === "exists" || step.join === "notExists";
    return { ...step, right: prune(step.right, tests ? own : needed) };
  });

  return { ...plan, select, steps: steps.toReversed() };
}

/** The columns that a plan reads from each of its sources. */
export function reads(plan: Plan, found = new Map<string, Wanted>()): ReadonlyMap<string, Wanted> {
  const { from, steps, select } = plan;

  // Only the steps through the first that makes its own columns read the source's.
  const end = steps.findIndex((step) => "select" in step || "groupBy" in step);
  const first = end < 0 ? [...steps, { select }] : steps.slice(0, end + 1);

  // Comparing whole rows needs every column.
  const own = first.some((step) => "distinct" in step)
    ? undefined
    : columnsIn(first.flatMap(expressions));

  const others = found.get(from);
  found.set(from, found.has(from) ? own && others && new Set([...own, ...others]) : own);

  for (const step of steps) {
    if ("join" in step) {
      reads(step.right, found);
    }
  }

  return found;
}

// Every row of a source, whose own query needs no other around it.
const selectAll = (source: string) =>
  source.startsWith("(SELECT ") ? source.slice(1, -1) : `SELECT * FROM ${source}`;

/** A compiled query. */
export type Compiled = Statement & {
  /** What to select from instead, if the query only picks some of its columns. */
  readonly origin: string | undefined;
  /** The query with each row as a JSON array of these columns, in order of others. */
  readonly rows: (columns: Columns, order: readonly string[]) => string;
};

export function compile(plan: Plan, names: Names, output?: Columns): Compiled {
  const steps = new Map<string, string>();
  let used = 0;
  const fresh = () => `_tb${used++}`;

  const include = (statement: Statement) => {
    for (const [name, step] of statement.steps) {
      steps.set(name, step);
    }

    return statement.sql;
  };

  const add = (sql: string) => include(stepOf(sql, new Map()));

  // Collect a function's answers once, or SQLite would search its history for every key.
  const answers = (functionId: string, includeFailures: boolean) =>
    add(selectAll(include(names.answers(functionId, includeFailures))));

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
      return moved(v, name);
    }

    function logical(args: readonly Node[], identity: number, guard?: string): Value {
      // Plain comparisons have no calls or arithmetic to guard. SQLite can
      // evaluate these directly, including the engine's status filters.
      if (args.every(simplePredicate)) {
        const terms = args.map((arg) => plain(read(arg)));
        return { kind: "boolean", sql: `(${terms.join(identity ? " AND " : " OR ")})` };
      }

      const [first, ...rest] = args;
      const start = read(first!, guard);
      let prior = bind(given([start], "boolean", plain(start)), guard);

      for (const arg of rest) {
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
        return bool(`${part(a, ["_tag"])} IS ${text(op.slice(2))}`);
      case "greatest":
        return num(`max(${x}, ${plain(b)})`);
      case "ceil":
        return num(`ceil(${x})`);
      case "cosineSimilarity":
        return num(cosine(a.sql, b.sql));
      case "add":
      case "sub":
      case "mul":
      case "div":
        return num(finite(op, arithmetic(op, x, plain(b))));
      default:
        throw new Error(`Unexpected branch: ${op}`);
    }
  }

  // The query so far is `SELECT fields FROM from WHERE where`. A step that can fail, or
  // that computes a value, is stored, so that it sees exactly the rows of those before it.
  // The rest join the same SELECT, whose conditions SQLite can test in any order.
  const origin = names.source(plan.from);
  let source = include(origin);
  let from = `${source} AS t`;
  let fields = references(origin.columns, "t");
  let held = origin.partial ? [] : [...fields.keys()];
  let whole: ReadonlySet<string> = new Set(fields.keys());
  let where = "";
  let safe = true;

  function read(values: Fields) {
    const columns = projection(values, held);
    const copies = columns === "t.*" && from === `${source} AS t` && !where;
    return copies ? selectAll(source) : `SELECT ${columns} FROM ${from}${where}`;
  }

  const filter = (condition: string) => {
    where += `${where ? " AND" : " WHERE"} ${condition}`;
  };

  // `stored` names the columns of the stored rows, which can have more than `columns`.
  function store(sql: string, columns = columnsOf(fields), stored = [...columns.keys()]) {
    source = add(sql);
    held = stored;
    from = `${source} AS t`;
    fields = references(columns, "t");
    where = "";
    safe = true;
  }

  // Conditions share a WHERE only if none can fail on a row that another drops.
  function settle(harmless: boolean) {
    if (where && !(safe && harmless)) {
      store(read(fields));
    }

    safe = harmless;
  }

  const temp = () => {
    let name = fresh();

    while (fields.has(name)) {
      name = fresh();
    }

    return name;
  };

  const windows = new Map<Node, Value & { name: string }>();

  const value = (node: Node) =>
    expr(
      node,
      (path) => pathOf(fields, path, new Map([...fields].filter(([name]) => whole.has(name)))),
      windows,
    );

  // Whether a value is only a column or a constant, which costs nothing to repeat.
  const direct = (node: Node, v: Value) =>
    !v.waits && ("literal" in node || "window" in node || [...fields.values()].includes(v));

  // Compare adjacent keys in the same order as the running aggregate. Ties
  // and mixed numeric domains must fail even inside an unchosen branch.
  function window(node: Extract<Node, { window: AggregateNode }>) {
    const parts = windowParts(node).map(value);
    const inputs = new Map(fields);

    for (const v of windows.values()) {
      inputs.set(v.name, v);
    }

    // A column needs no copy.
    const refs = parts.map((v, i) => {
      if ("literal" in windowParts(node)[i]!) {
        return v;
      }

      const known = [...inputs].find(([, input]) => input === v)?.[0];
      const name = known ?? temp();
      inputs.set(name, v);
      return moved(v, quoted(name));
    });

    store(read(inputs), columnsOf(fields), [...inputs.keys()]);
    const [p, o, v] = refs as [Value, Value, Value];

    const known = refs
      .filter((r) => r.waits)
      .map(ready)
      .join(" AND ");

    const guarded = (r: Value) => (r.waits ? moved(r, `CASE WHEN ${known} THEN ${r.sql} END`) : r);

    const by = order(guarded(o), "asc", "number");
    const partition = `PARTITION BY ${known ? `${known}, ` : ""}${p.sql}`;
    const over = " OVER running";
    const novel = temp();

    if (node.window.distinct) {
      store(
        `SELECT *, row_number() OVER (${partition}, ${v.sql} ORDER BY ${by}) AS ${novel} FROM ${source}`,
        columnsOf(fields),
        [...held, novel],
      );
    }

    const total = reduce(
      node.window,
      guarded(v),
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

    store(
      `SELECT *, ${checked.sql} AS ${name} FROM ${source} WINDOW running AS (${partition} ORDER BY ${by} ROWS UNBOUNDED PRECEDING)`,
      columnsOf(fields),
      [...held, name],
    );

    windows.set(node, { ...checked, name, sql: `t.${name}` });
  }

  function join(step: Extract<Step, { join: string }>) {
    const right = compile(step.right, names);
    const alias = fresh();

    const read = (matches: Fields) => {
      const on = expr(
        step.on,
        ([side, ...path]) => pathOf(side === "left" ? fields : matches, path),
        windows,
      );

      return condition(on);
    };

    const harmless = simplePredicate(step.on);
    settle(harmless);
    const matches = references(right.columns, alias);
    const operand = nested(right);
    const table = operand.sql.startsWith('"');

    if (step.join === "exists" || step.join === "notExists") {
      // SQLite indexes a stored relation once, but scans a subquery for every left row.
      const rows = include(table ? stepOf(right.sql, right.columns, right.steps) : stored(operand));

      filter(
        `${step.join === "notExists" ? "NOT " : ""}EXISTS (SELECT 1 FROM ${rows} AS ${alias} WHERE ${read(matches)})`,
      );

      return;
    }

    const outer = step.join === "left";
    const wide = fields.size + right.columns.size > widest;

    const side = (name: string, of: Fields, packed: string): Fields =>
      wide || !of.size
        ? new Map([[name, { kind: "json", sql: packed }]])
        : new Map(Array.from(of, ([column, v]) => [name + separator + column, v]));

    const present = new Map(
      Array.from(matches, ([name, v]): [string, Value] => [
        name,
        outer && v.kind === "json" ? moved(v, `coalesce(nullif(${v.sql}, ${absent}), 'null')`) : v,
      ]),
    );

    // SQLite keeps the order of a cross join, so it reads the left side once and looks up
    // each row in the right. The other way around, it could unpack bound rows repeatedly.
    const rows = include(table ? operand : stored(operand));

    from += ` ${outer ? "LEFT" : "CROSS"} JOIN ${rows} AS ${alias} ON ${read(matches)}`;

    // The left side can itself be a join, whose sides stay nested when packed.
    fields = new Map([
      ...side("left", fields, rowOf(fields)),
      ...side("right", present, objectOf(matches, outer)),
    ]);

    whole = new Set(fields.keys());

    if (wide || !harmless) {
      store(`SELECT ${projection(fields)} FROM ${from}${where}`);
    }
  }

  function ranked(step: Extract<Step, { orderBy: unknown }>) {
    const grouped = "distinctOn" in step;
    const inputs = new Map(fields);
    const nodes = [...(grouped ? [step.distinctOn] : []), ...step.orderBy.map(({ node }) => node)];

    const all = nodes.map((node) => {
      const v = value(node);
      const name = temp();
      inputs.set(name, v);
      return { v, name, direct: direct(node, v) };
    });

    const computed = !all.every(({ direct }) => direct);

    if (computed) {
      store(read(inputs), columnsOf(fields), [...inputs.keys()]);
    }

    const values = all.map(({ v, name }) => (computed ? moved(v, `t.${name}`) : v));
    const partition = grouped ? [values[0]!] : [];
    const keys = grouped ? values.slice(1) : values;

    for (const v of values.filter((v) => v.waits)) {
      filter(ready(v));
    }

    // Only a value stored as JSON can be either kind of number.
    const mixed = keys.flatMap((v, i) => {
      const peers = [...partition, ...keys.slice(0, i)].map((k) => k.sql);
      const over = `OVER (${peers.length ? `PARTITION BY ${peers.join(", ")}` : ""})`;
      const string = `(typeof(${plain(v)}) = 'text')`;
      return v.kind === "json" ? [`min(${string}) ${over} <> max(${string}) ${over}`] : [];
    });

    const by = step.orderBy
      .map(({ direction, type }, i) => order(keys[i]!, direction, type))
      .join(", ");

    const op = grouped ? "distinctOn" : "orderBy";
    const valid = temp();
    const place = temp();
    const groups = partition.length ? `PARTITION BY ${partition[0]!.sql} ` : "";

    const comparable = mixed.length
      ? `WHEN ${mixed.join(" OR ")} THEN ${raise(`${op} needs comparable values for each key`)} `
      : "";

    store(
      `SELECT ${projection(fields, held)}, CASE ${comparable}WHEN count(*) OVER (PARTITION BY ${values.map((v) => v.sql).join(", ")}) > 1
        THEN ${raise(`${op} needs a unique order`)} ELSE 1 END AS ${valid},
        row_number() OVER (${groups}ORDER BY ${by}) AS ${place} FROM ${from}${where}`,
      columnsOf(fields),
      [...fields.keys(), valid, place],
    );

    filter(`${valid} AND ${place} <= ${grouped ? 1 : step.limit}`);
  }

  function group(step: Extract<Step, { groupBy: unknown }>) {
    const inputs = new Map<string, Value>();
    const simple = expressions(step).every((node) => "path" in node || "literal" in node);

    const input = (node: Node) => {
      const v = value(node);

      if (simple) {
        return v;
      }

      const name = temp();
      inputs.set(name, v);
      return moved(v, `t.${name}`);
    };

    const result: Fields = new Map(Object.entries(step.groupBy).map(([k, n]) => [k, input(n)]));
    const keys = [...result.values()].map((v) => v.sql);

    for (const [name, aggregate] of Object.entries(step.aggregate)) {
      result.set(name, reduce(aggregate, input(aggregate.value)));
    }

    if (!simple) {
      store(read(inputs), new Map(), [...inputs.keys()]);

      for (const [name, v] of inputs) {
        if (v.waits) {
          filter(ready(moved(v, `t.${name}`)));
        }
      }
    }

    store(
      `SELECT ${result.size ? projection(result) : "count(*)"} FROM ${from}${where}${keys.length ? ` GROUP BY ${keys.join(", ")}` : ""}`,
      columnsOf(result),
    );

    whole = new Set(fields.keys());
  }

  function unnest(step: Extract<Step, { unnest: unknown }>) {
    let items = value(step.unnest);

    if (where || !direct(step.unnest, items)) {
      const name = temp();
      const inputs = new Map(fields).set(name, items);
      store(read(inputs), columnsOf(fields), [...inputs.keys()]);
      items = moved(items, `t.${name}`);
    }

    const array = items.waits ? `CASE WHEN ${ready(items)} THEN ${items.sql} END` : items.sql;
    fields.set(step.as, { kind: "json", sql: `${items.sql} -> e.key` });
    store(`SELECT ${projection(fields, held)} FROM ${from}, json_each(${array}) AS e`);
  }

  function project(select: Plan["select"], last: boolean) {
    const entries = Object.entries(select);

    // A required answer filters its input by an ordinary join. Inside a
    // branch the expression decides whether the answer is needed at all.
    const required = entries.every(
      ([, node]) => "path" in node || ("call" in node && "path" in node.argument),
    );

    if (required && !safe) {
      settle(true);
    }

    const result: Fields = new Map();
    let joins = "";
    let cheap = true;

    for (const [name, node] of entries) {
      if (required && "call" in node) {
        const alias = fresh();
        const key = keyText(names.key(node.call), json(value(node.argument)));
        joins += ` CROSS JOIN ${answers(node.call, false)} AS ${alias} ON ${alias}.key = ${key} AND ${alias}.value IS NOT NULL`;
        result.set(name, { kind: "json", sql: `${alias}.value` });
      } else {
        const v = value(node);
        cheap &&= direct(node, v);
        result.set(name, v);
      }
    }

    from += joins;
    fields = result;
    whole = new Set(fields.keys());
    const waiting = [...result].filter(([, v]) => v.waits);

    if (waiting.length || !(cheap || last)) {
      store(read(fields));

      for (const [name, v] of waiting) {
        filter(ready(moved(v, `t.${quoted(name)}`)));
        safe = false;
      }
    }
  }

  for (const step of [...plan.steps, { select: plan.select }]) {
    windows.clear();

    for (const node of new Set(expressions(step).flatMap(windowsIn))) {
      window(node);
    }

    if ("where" in step) {
      settle(simplePredicate(step.where));
      filter(condition(value(step.where)));
    } else if ("unnest" in step) {
      unnest(step);
    } else if ("distinct" in step) {
      store(`SELECT DISTINCT ${projection(fields, held)} FROM ${from}${where}`);
    } else if ("join" in step) {
      join(step);
    } else if ("groupBy" in step) {
      group(step);
    } else if ("orderBy" in step) {
      ranked(step);
    } else {
      project(step.select, step.select === plan.select);
    }
  }

  // Nested paths and call results have a JSON representation until the output
  // schema tells us which SQLite scalar to expose to the next view.
  function finish(): Compiled {
    for (const [name, kind] of output ?? []) {
      const v = fields.get(name)!;

      if (v.kind !== kind) {
        fields.set(name, { sql: kind === "json" ? json(v) : typed(plain(v), kind), kind });
      }
    }

    const alone = from === `${source} AS t` && !where;
    const picks = alone && [...fields].every(([name, v]) => v.sql === `t.${quoted(name)}`);

    return {
      sql: read(fields),
      columns: columnsOf(fields),
      steps,
      origin: picks ? source : undefined,
      rows: (columns, order) => {
        const values = Array.from(columns.keys(), (name) => cell(fields.get(name)!));
        const by = order.map((name) => fields.get(name)!.sql).join(", ");
        return `SELECT CAST(json_array(${values.join(", ")}) AS BLOB) AS row FROM ${from}${where}${by && ` ORDER BY ${by}`}`;
      },
    };
  }

  return finish();
}

/** A compiled query as something to select from, which can have more columns. */
export const nested = ({ origin, sql, columns, steps }: Compiled): Statement => ({
  sql: origin ?? subquery(sql),
  columns,
  steps,
  partial: origin !== undefined,
});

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
  steps: stepsOf(sources),
  sql: unionAll(
    sources.map((source) => {
      if (!source.partial && encode([...source.columns]) === encode([...columns])) {
        // A compound can't be a member, since workerd limits the terms of one.
        return source.sql.includes("UNION ALL")
          ? `SELECT * FROM ${source.sql}`
          : selectAll(source.sql);
      }

      const fields = Array.from(columns, ([name, kind]): [string, Value] => {
        const v = { sql: `u.${quoted(name)}`, kind: source.columns.get(name)! };
        return [name, v.kind === kind ? v : { sql: kind === "json" ? json(v) : plain(v), kind }];
      });

      return `SELECT ${projection(new Map(fields))} FROM ${source.sql} AS u`;
    }),
  ),
});

const harmless = new Set([
  "eq",
  "inArray",
  "gt",
  "lt",
  "lte",
  "isNull",
  "isNotNull",
  "isSome",
  "isSuccess",
  "isFailure",
  "and",
  "or",
]);

// Whether a condition compares only columns and constants, which can't fail.
function simplePredicate(node: Node): boolean {
  if ("path" in node || "literal" in node) {
    return true;
  }

  return "op" in node && harmless.has(node.op) && node.args.every(simplePredicate);
}
