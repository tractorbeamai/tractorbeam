import * as Predicate from "effect/Predicate";

import type { KeyParts } from "./fn.ts";
import {
  expressions,
  windowParts,
  windowsIn,
  type AggregateNode,
  type Node,
  type RelationPlan,
  type Step,
} from "./query.ts";
import { stringify } from "./value.ts";

// Compiles a query to one SQLite statement with a `row` column.
//
// Every value is canonical JSON text: object keys sorted, and each number
// written the way `number` below writes it. Equal values therefore have equal
// text, so `=`, GROUP BY and DISTINCT need no other notion of equality.
//
// Three markers aren't JSON. `undefined` is an absent field. An expression that
// needs a call's answer is `pending` while the call may still give one, and SQL
// NULL once it never will.

// What a compiled query reads. Relations have a `row` column. Answers have a
// `key` and a `value` for each call that ended, with NULL if it gave no value.
export type Names = {
  readonly relation: (name: string) => string;
  readonly answers: (functionId: string) => string;
  readonly key: (functionId: string) => KeyParts;
};

const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
const json = (value: unknown) => text(stringify(value));
const absent = text("undefined");
const empty = `(${text("null")}, ${absent})`;
const pending = text("pending");

const ready = (...values: readonly string[]) =>
  values.map((value) => `${value} <> ${pending}`).join(" AND ") || "1";

// `body` once every value is ready. One NULL settles it, whatever the others wait for.
const given = (values: readonly string[], body: string) =>
  `CASE WHEN ${ready(...values)} THEN ${body} WHEN ${values.join(" || ")} IS NOT NULL THEN ${pending} END`;

// SQLite has no function that fails with a message outside a trigger, but it
// repeats a malformed JSON path in its error.
const raise = (message: string) => `json_extract('{}', ${text(message)})`;

// The message that `raise` gave, if that is why a query failed.
export const failure = (error: unknown) =>
  Predicate.isError(error) ? /bad JSON path: '(.*)'/.exec(error.message)?.[1] : undefined;

const pathText = (path: readonly string[]) =>
  text(`$${path.map((field) => `.${stringify(field)}`).join("")}`);

const isTrue = (test: string) => `CASE WHEN ${test} THEN 'true' ELSE 'false' END`;

// How SQL reads a number from its text, and writes one back.
const real = (value: string) => `((${value} ->> '$') + 0.0)`;

export const number = (value: string) =>
  `(SELECT CASE WHEN v = CAST(v AS INTEGER) AND abs(v) <= 9007199254740991
    THEN CAST(CAST(v AS INTEGER) AS TEXT) ELSE json_quote(v) END FROM (SELECT ${value} AS v))`;

const literal = (value: string | number | boolean | null) =>
  typeof value === "number" && !Number.isSafeInteger(value)
    ? number(`CAST(${text(String(value))} AS REAL)`)
    : json(Object.is(value, -0) ? 0 : value);

// Bigints are JSON strings of any length. Compare their signs, then their
// lengths, then their digits. Numbers differ in the first term already.
function order(value: string, direction: "asc" | "desc", type: "string" | "number" | "bigint") {
  const down = direction === "desc" ? " DESC" : "";
  const plain = `(${value} ->> '$')`;

  if (type === "string") {
    return `${plain}${down}`;
  }

  const negative = `(${plain} LIKE '-%')`;
  const flipped = direction === "desc" ? "" : " DESC";

  return [
    `CASE WHEN ${quoted(value)} THEN NULL ELSE ${plain} END${down}`,
    `${negative}${flipped}`,
    `CASE WHEN ${negative} THEN -length(${plain}) ELSE length(${plain}) END${down}`,
    `CASE WHEN ${negative} THEN NULL ELSE ${plain} END${down}`,
    `${plain}${flipped}`,
  ].join(", ");
}

const quoted = (value: string) => `(${value} LIKE '"%')`;

function object(fields: readonly (readonly [string, string])[]) {
  if (!fields.length) {
    return "'{}'";
  }

  const parts = fields
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(
      ([name, value]) =>
        `(SELECT CASE WHEN v = ${absent} THEN '' ELSE ${text(`,${stringify(name)}:`)} || v END FROM (SELECT ${value} AS v))`,
    );

  return `('{' || substr(${parts.join(" || ")}, 2) || '}')`;
}

// Where an expression finds its row. A window's result is a column by then.
type Scope = {
  readonly path: (path: readonly string[]) => string;
  readonly window: (node: Node) => string;
};

const field = (row: string, path: readonly string[]) =>
  path.length ? `coalesce(${row} -> ${pathText(path)}, ${absent})` : row;

const inRow = (alias: string, windows: ReadonlyMap<Node, string> = new Map()): Scope => ({
  path: (path) => (path.length ? field(`${alias}.row`, path) : `${alias}.original`),
  window: (node) => `${alias}.${windows.get(node)!}`,
});

// A memo key, given the text of the call's input.
export function keyText({ prefix, fields }: KeyParts, input: string) {
  const head = stringify(prefix).slice(0, -1);
  const parts = fields ? fields.map((name) => field(input, [name])) : [input];
  return `(${[text(head), ...parts.flatMap((part) => ["','", part])].join(" || ")} || ']')`;
}

export function compile(root: RelationPlan, names: Names): string {
  const steps: string[] = [];
  let used = 0;

  const fresh = (prefix: string) => `${prefix}${used++}`;

  // Steps are materialized so that a step never evaluates, or fails on, a row
  // that an earlier one removed.
  const add = (sql: string) => {
    const name = fresh("s");
    steps.push(`${name} AS MATERIALIZED (${sql})`);
    return name;
  };

  // Names a value that `body` uses more than once.
  const bind = (value: string, body: (name: string) => string) => {
    const name = fresh("v");
    return `(WITH ${name}(v) AS MATERIALIZED (SELECT ${value}) SELECT ${body(`${name}.v`)} FROM ${name})`;
  };

  const finite = (op: string, value: string) =>
    bind(
      value,
      (v) =>
        `CASE WHEN abs(${v}) = 9e999 THEN ${raise(`${op} must produce a finite number`)} ELSE ${number(v)} END`,
    );

  const keyOf = (id: string, input: string) => `json_quote(${keyText(names.key(id), input)})`;

  function cosine(a: string, b: string) {
    const scaled = (vector: string) =>
      `SELECT key, value / (max(abs(value)) OVER () + 0.0) AS n FROM json_each(${vector})`;

    const invalid = raise("cosineSimilarity needs finite nonzero vectors");

    return `CASE WHEN coalesce((SELECT max(abs(value)) FROM json_each(${a})), 0) = 0
        OR coalesce((SELECT max(abs(value)) FROM json_each(${b})), 0) = 0 THEN ${invalid}
      WHEN json_array_length(${a}) <> json_array_length(${b})
        THEN ${raise("cosineSimilarity needs vectors of equal length")}
      ELSE ${number(`(SELECT sum(x.n * y.n) / sqrt(sum(x.n * x.n) * sum(y.n * y.n))
        FROM (${scaled(a)}) AS x JOIN (${scaled(b)}) AS y ON x.key = y.key)`)} END`;
  }

  function expr(node: Node, scope: Scope): string {
    if ("path" in node) {
      return scope.path(node.path);
    }

    if ("literal" in node) {
      return literal(node.literal);
    }

    if ("memoKey" in node) {
      return bind(expr(node.argument, scope), (v) => given([v], keyOf(node.memoKey, v)));
    }

    if ("call" in node) {
      const key = bind(expr(node.argument, scope), (v) => given([v], keyOf(node.call, v)));

      return bind(key, (k) =>
        given(
          [k],
          `(SELECT CASE WHEN count(*) THEN max(value) ELSE ${pending} END
            FROM ${names.answers(node.call)} WHERE key = ${k})`,
        ),
      );
    }

    if ("window" in node) {
      return scope.window(node);
    }

    const [first, second, third] = node.args as [Node, Node, Node];

    switch (node.op) {
      case "when":
        return bind(
          expr(first, scope),
          (v) =>
            `CASE WHEN ${v} = 'true' THEN ${expr(second, scope)} WHEN ${ready(v)} THEN ${expr(third, scope)} ELSE ${v} END`,
        );
      case "coalesce":
        return bind(
          expr(first, scope),
          (v) => `CASE WHEN ${v} IN ${empty} THEN ${expr(second, scope)} ELSE ${v} END`,
        );
      case "and":
      case "or": {
        const identity = text(String(node.op === "and"));

        // An argument that will never have a value lets the rest decide, but they
        // can't make the result the identity.
        return node.args.reduceRight(
          (rest, arg) =>
            bind(
              expr(arg, scope),
              (v) =>
                `CASE WHEN coalesce(${v}, ${identity}) = ${identity}
                  THEN nullif(${rest}, CASE WHEN ${v} IS NULL THEN ${identity} END) ELSE ${v} END`,
            ),
          identity,
        );
      }
      default:
    }

    return bind(expr(first, scope), (a) => {
      const unary = (body: string) => given([a], body);

      const binary = (body: (b: string) => string) =>
        bind(expr(second, scope), (b) => given([a, b], body(b)));

      const tagged = (tag: string) =>
        unary(
          `CASE WHEN ${a} NOT IN ${empty} AND ${a} ->> '$._tag' = ${text(tag)} THEN 'true' ELSE 'false' END`,
        );

      const compare = (op: string) => binary((b) => isTrue(`${real(a)} ${op} ${real(b)}`));

      const arithmetic = (op: string) =>
        binary((b) => finite(node.op, `${real(a)} ${op} ${real(b)}`));

      switch (node.op) {
        case "eq":
          return binary((b) => isTrue(`${a} = ${b}`));
        case "gt":
          return compare(">");
        case "lt":
          return compare("<");
        case "lte":
          return compare("<=");
        case "add":
          return arithmetic("+");
        case "sub":
          return arithmetic("-");
        case "mul":
          return arithmetic("*");
        case "div":
          return binary(
            (b) =>
              `CASE WHEN ${real(b)} = 0 THEN 'null' ELSE ${finite(node.op, `${real(a)} / ${real(b)}`)} END`,
          );
        case "greatest":
          return binary((b) => number(`max(${real(a)}, ${real(b)})`));
        case "ceil":
          return unary(number(`ceil(${real(a)})`));
        case "cosineSimilarity":
          return binary((b) => cosine(a, b));
        case "isNotNull":
          return unary(isTrue(`${a} NOT IN ${empty}`));
        case "isNull":
          return unary(isTrue(`${a} = 'null'`));
        case "isSome":
          return tagged("Some");
        case "isSuccess":
          return tagged("Success");
        default:
          return tagged("Failure");
      }
    });
  }

  // An aggregate over the text in `value`. `over` turns it into a window. Compute it
  // as a column, since inside a scalar subquery it would range over that subquery.
  function reduce({ op, distinct }: AggregateNode, value: string, counted: string, over = "") {
    const each = distinct && !over ? "DISTINCT " : "";

    if (op === "arrayAgg") {
      const item = `CASE WHEN ${value} = ${absent} THEN 'null' ELSE ${value} END`;
      // Equal multisets give equal arrays. A window follows its own order.
      const sorted = over ? "" : ` ORDER BY ${item}`;
      return `group_concat(${each}${item}${sorted}) FILTER (WHERE ${counted})${over}`;
    }

    // A window computes its operand before FILTER applies, so test for markers here.
    const operand = op === "count" ? value : real(value);
    return `${op}(${each}CASE WHEN ${counted} AND ${value} NOT IN ${empty} THEN ${operand} END)${over}`;
  }

  // The text of an aggregate's column.
  function reduced({ op }: AggregateNode, column: string) {
    if (op === "arrayAgg") {
      return `'[' || coalesce(${column}, '') || ']'`;
    }

    const failed = raise(`${op} must produce a finite number`);

    return op === "count"
      ? `CAST(${column} AS TEXT)`
      : `CASE WHEN ${column} IS NULL THEN 'null' WHEN abs(${column}) = 9e999 THEN ${failed} ELSE ${number(column)} END`;
  }

  // Every operator that ranks rows needs a total order, so replay and arrival
  // order can't change the result. `test` picks the rows that are ranked.
  function ranked(
    operator: string,
    from: string,
    partition: readonly string[],
    keys: readonly string[],
    test = "1",
  ) {
    const mixed = keys.map((key, i) => {
      const peers = [...partition, ...keys.slice(0, i)];
      const over = `OVER (${peers.length ? `PARTITION BY ${peers.join(", ")}` : ""})`;
      return `min(${quoted(key)}) ${over} <> max(${quoted(key)}) ${over}`;
    });

    const counted = add(`SELECT *, ${mixed.join(" OR ")} AS mixed,
      count(*) OVER (PARTITION BY ${[...partition, ...keys].join(", ")}) AS copies FROM ${from}`);

    return add(`SELECT * FROM ${counted} WHERE CASE WHEN (${test}) IS NOT 1 THEN 1
      WHEN mixed THEN ${raise(`${operator} needs comparable values for each key`)}
      WHEN copies > 1 THEN ${raise(`${operator} needs a unique order`)} ELSE 1 END`);
  }

  // Computes a step's windows, as extra columns. SQLite expands a step again for
  // each read of it, so read each one only once.
  function withWindows(from: string, step: Step) {
    const windows = new Map<Node, string>();
    let source = from;

    for (const node of new Set(expressions(step).flatMap(windowsIn))) {
      const [p, o, v] = windowParts(node).map((part) => expr(part, inRow("t", windows)));
      const inputs = add(`SELECT t.*, ${p} AS p, ${o} AS o, ${v} AS v FROM ${source} AS t`);
      const known = ready("p", "o", "v");
      const orderBy = order(`nullif(o, ${pending})`, "asc", "number");

      const marked = add(`SELECT *,
        ${node.window.distinct ? `row_number() OVER (PARTITION BY ${known}, p, v ORDER BY ${orderBy}) = 1` : "1"} AS novel
        FROM ${inputs}`);

      const checked = ranked("over", marked, [known, "p"], ["o"], known);
      const over = ` OVER (PARTITION BY p ORDER BY ${orderBy} ROWS UNBOUNDED PRECEDING)`;
      const kept = Array.from(windows.values(), (column) => `, ${column}`).join("");
      const name = fresh("w");

      const totals = add(`SELECT row, original${kept}, p, o, v,
        ${reduce(node.window, "v", `${known} AND novel`, over)} AS total FROM ${checked}`);

      source = add(`SELECT row, original${kept},
        ${given(["p", "o", "v"], reduced(node.window, "total"))} AS ${name} FROM ${totals}`);

      windows.set(node, name);
    }

    return { source, windows };
  }

  function relation({ from, steps, select }: RelationPlan): string {
    let rows = add(`SELECT row, row AS original FROM ${names.relation(from)}`);

    const each = (step: Step) => {
      const { source, windows } = withWindows(rows, step);
      return { source: `${source} AS t`, scope: inRow("t", windows) };
    };

    for (const step of [...steps, { select }]) {
      if ("where" in step) {
        const { source, scope } = each(step);
        rows = add(`SELECT row, original FROM ${source} WHERE ${expr(step.where, scope)} = 'true'`);
      } else if ("unnest" in step) {
        const { source, scope } = each(step);

        const items = add(
          `SELECT row, original, ${expr(step.unnest, scope)} AS items FROM ${source}`,
        );

        rows =
          add(`SELECT json_set(row, ${pathText([step.as])}, json(items -> key)) AS row, original
          FROM (SELECT row, original, items, e.key AS key FROM ${items}, json_each(nullif(items, ${pending})) AS e)`);
      } else if ("limit" in step) {
        const { source, scope } = each(step);
        const keys = step.orderBy.map((_, index) => `k${index}`);

        const keyed = add(
          `SELECT row, original, ${step.orderBy.map(({ node }, i) => `${expr(node, scope)} AS ${keys[i]}`).join(", ")} FROM ${source}`,
        );

        const known = add(`SELECT * FROM ${keyed} WHERE ${ready(...keys)}`);
        const checked = ranked("orderBy", known, [], keys);

        rows = add(`SELECT row, original FROM ${checked}
          ORDER BY ${step.orderBy.map(({ direction, type }, i) => order(keys[i]!, direction, type)).join(", ")}
          LIMIT ${step.limit}`);
      } else if ("distinct" in step) {
        rows = add(`SELECT row, min(original) AS original FROM ${rows} GROUP BY row`);
      } else if ("join" in step) {
        const right = relation(step.right);

        const pair = object([
          ["left", "l.row"],
          ["right", "r.row"],
        ]);

        const scope: Scope = {
          path: ([side, ...path]) =>
            side === undefined ? pair : field(side === "left" ? "l.row" : "r.row", path),
          window: () => {
            throw new Error("A join predicate can't define a window");
          },
        };

        const on = `${expr(step.on, scope)} = 'true'`;

        if (step.join === "semi" || step.join === "anti") {
          const not = step.join === "anti" ? "NOT " : "";

          rows = add(
            `SELECT row, original FROM ${rows} AS l WHERE ${not}EXISTS (SELECT 1 FROM ${right} AS r WHERE ${on})`,
          );
        } else if (step.join === "left") {
          // A left join's columns are nullable, not optional.
          const nullable = object(
            Object.keys(step.right.select).map((name) => [
              name,
              `coalesce(r.row -> ${pathText([name])}, 'null')`,
            ]),
          );

          const joined = object([
            ["left", "l.row"],
            ["right", nullable],
          ]);

          const pairs = add(
            `SELECT ${joined} AS row FROM ${rows} AS l LEFT JOIN ${right} AS r ON ${on}`,
          );

          rows = add(`SELECT row, row AS original FROM ${pairs}`);
        } else {
          const pairs = add(
            `SELECT ${pair} AS row FROM ${rows} AS l CROSS JOIN ${right} AS r WHERE ${on}`,
          );

          rows = add(`SELECT row, row AS original FROM ${pairs}`);
        }
      } else if ("groupBy" in step) {
        const keys = Object.entries(step.groupBy).map(([name, node], i) => ({
          name,
          node,
          column: `k${i}`,
        }));

        const values = Object.entries(step.aggregate).map(([name, node], i) => ({
          name,
          node,
          column: `m${i}`,
        }));

        const { source, scope } = each(step);

        const columns = [
          ...keys.map(({ node, column }) => `${expr(node, scope)} AS ${column}`),
          ...values.map(({ node, column }) => `${expr(node.value, scope)} AS ${column}`),
        ];

        const inputs = add(`SELECT ${columns.join(", ") || "1"} FROM ${source}`);

        const known = ready(...[...keys, ...values].map(({ column }) => column));

        const results = [
          ...keys.map(({ column }) => column),
          ...values.map(({ node, column }) => `${reduce(node, column, "1")} AS ${column}`),
        ];

        // Without keys, SQL also gives an empty input one group.
        const grouped =
          add(`SELECT ${results.join(", ") || "count(*)"} FROM ${inputs} WHERE ${known}
          ${keys.length ? `GROUP BY ${keys.map(({ column }) => column).join(", ")}` : ""}`);

        const built = add(
          `SELECT ${object([
            ...keys.map(({ name, column }) => [name, column] as const),
            ...values.map(({ name, node, column }) => [name, reduced(node, column)] as const),
          ])} AS row FROM ${grouped}`,
        );

        rows = add(`SELECT row, row AS original FROM ${built}`);
      } else if ("latestBy" in step) {
        const { source, scope } = each(step);

        const keyed = add(
          `SELECT row, original, ${expr(step.latestBy, scope)} AS k, ${expr(step.orderBy, scope)} AS o FROM ${source}`,
        );

        const known = add(`SELECT * FROM ${keyed} WHERE ${ready("k", "o")}`);
        const checked = ranked("latestBy", known, ["k"], ["o"]);

        const placed = add(`SELECT row, original,
          row_number() OVER (PARTITION BY k ORDER BY ${order("o", "desc", "number")}) AS place
          FROM ${checked}`);

        rows = add(`SELECT row, original FROM ${placed} WHERE place = 1`);
      } else {
        const fields = Object.entries("extend" in step ? step.extend : step.select);
        const names = fields.map((_, i) => `f${i}`);
        const { source, scope } = each(step);

        const valued = add(
          `SELECT ${["row", "original", ...fields.map(([, node], i) => `${expr(node, scope)} AS f${i}`)].join(", ")} FROM ${source}`,
        );

        const known = add(`SELECT * FROM ${valued} WHERE ${ready(...names)}`);

        if ("extend" in step) {
          const extended = fields.reduce(
            (row, [name], i) =>
              `CASE WHEN f${i} = ${absent} THEN ${row} ELSE json_set(${row}, ${pathText([name])}, json(f${i})) END`,
            "row",
          );

          rows = add(`SELECT ${extended} AS row, original FROM ${known}`);
        } else {
          const selected = add(
            `SELECT ${object(fields.map(([name], i) => [name, `f${i}`]))} AS row FROM ${known}`,
          );

          rows = add(`SELECT row, row AS original FROM ${selected}`);
        }
      }
    }

    return rows;
  }

  const result = relation(root);
  return `WITH ${steps.join(",\n")} SELECT row FROM ${result}`;
}
