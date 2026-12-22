import * as Predicate from "effect/Predicate";

import { guards } from "./demand.ts";
import type { KeyParts } from "./fn.ts";
import type { AggregateNode, Node, RelationPlan } from "./query.ts";
import { stringify } from "./value.ts";

// Compiles a query to one SQLite statement with a `row` column.
//
// Every value is canonical JSON text: object keys sorted, and each number
// written the way `number` below writes it. Equal values therefore have equal
// text, so `=`, GROUP BY and DISTINCT need no other notion of equality. SQL
// NULL means a value still waits for a function's answer, and `undefined`,
// which is not JSON, marks an absent field.

// What a compiled query reads. Relations have a `row` column, and answers have
// the call's `key` and its `value`.
export type Names = {
  readonly relation: (name: string) => string;
  readonly answers: (functionId: string) => string;
  readonly key: (functionId: string) => KeyParts;
};

const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
const json = (value: unknown) => text(stringify(value));
const absent = text("undefined");
const empty = `(${text("null")}, ${absent})`;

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
// lengths, then their digits. Numbers give the same first two terms for every row.
function order(value: string, direction: "asc" | "desc", type: "string" | "number" | "bigint") {
  const down = direction === "desc" ? " DESC" : "";

  if (type !== "bigint") {
    return `(${value} ->> '$')${down}`;
  }

  const digits = `(${value} ->> '$')`;
  const negative = `(${digits} LIKE '-%')`;
  const flipped = direction === "desc" ? "" : " DESC";

  return [
    `${negative}${flipped}`,
    `CASE WHEN ${negative} THEN -length(${digits}) ELSE length(${digits}) END${down}`,
    `CASE WHEN ${negative} THEN NULL ELSE ${digits} END${down}`,
    `${digits}${flipped}`,
  ].join(", ");
}

// Windows and latestBy accept only numbers and bigints, so a string is a bigint.
const position = (value: string, direction: "asc" | "desc") =>
  `CASE WHEN json_type(${value}) = 'text' THEN NULL ELSE (${value} ->> '$') END${
    direction === "desc" ? " DESC" : ""
  }, ${order(value, direction, "bigint")}`;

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

type Window = Extract<Node, { window: AggregateNode }>;

// Every use of a window outside other windows, with what must hold for a row to reach it.
function windowsIn(
  node: Node,
  reach: readonly Node[] = [],
): readonly { readonly node: Window; readonly reach: readonly Node[] }[] {
  if ("window" in node) {
    return [{ node, reach }];
  }

  if ("args" in node) {
    return node.args.flatMap((arg, index) => windowsIn(arg, [...reach, ...guards(node, index)]));
  }

  return "argument" in node ? windowsIn(node.argument, reach) : [];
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
      return bind(expr(node.argument, scope), (v) => keyOf(node.memoKey, v));
    }

    if ("call" in node) {
      const key = bind(expr(node.argument, scope), (v) => keyOf(node.call, v));
      return bind(key, (k) => `(SELECT value FROM ${names.answers(node.call)} WHERE key = ${k})`);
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
            `CASE WHEN ${v} IS NULL THEN NULL WHEN ${v} = 'true' THEN ${expr(second, scope)} ELSE ${expr(third, scope)} END`,
        );
      case "coalesce":
        return bind(
          expr(first, scope),
          (v) => `CASE WHEN ${v} IN ${empty} THEN ${expr(second, scope)} ELSE ${v} END`,
        );
      case "and":
      case "or": {
        const identity = text(String(node.op === "and"));

        return node.args.reduceRight(
          (rest, arg) =>
            bind(
              expr(arg, scope),
              (v) => `CASE WHEN ${v} IS ${identity} THEN ${rest} ELSE ${v} END`,
            ),
          identity,
        );
      }
      default:
    }

    return bind(expr(first, scope), (a) => {
      const unary = (body: string) => `CASE WHEN ${a} IS NOT NULL THEN ${body} END`;

      const binary = (body: (b: string) => string) =>
        bind(
          expr(second, scope),
          (b) => `CASE WHEN ${a} IS NOT NULL AND ${b} IS NOT NULL THEN ${body(b)} END`,
        );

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
  function reduce({ op, distinct }: AggregateNode, value: string, ready: string, over = "") {
    const each = distinct && !over ? "DISTINCT " : "";

    if (op === "arrayAgg") {
      const item = `CASE WHEN ${value} = ${absent} THEN 'null' ELSE ${value} END`;
      // Equal multisets give equal arrays. A window follows its own order.
      const sorted = over ? "" : ` ORDER BY ${item}`;
      return `group_concat(${each}${item}${sorted}) FILTER (WHERE ${ready})${over}`;
    }

    const operand = op === "count" ? value : real(value);
    return `${op}(${each}${operand}) FILTER (WHERE ${ready} AND ${value} NOT IN ${empty})${over}`;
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

  const unique = (message: string) => `CASE WHEN copies > 1 THEN ${raise(message)} ELSE 1 END`;

  // Computes the windows that a step's expressions read, as extra columns. One row
  // that reaches a window makes it read every row. If none does, it must not fail.
  // SQLite expands a step again for each read of it, so read each one only once.
  function withWindows(
    from: string,
    nodes: readonly Node[],
    windows = new Map<Node, string>(),
    // For each window around this one, the column that says whether a row reaches it.
    outer: readonly string[] = [],
  ) {
    let source = from;

    const uses = Map.groupBy(
      nodes.flatMap((node) => windowsIn(node)),
      ({ node }) => node,
    );

    for (const [node, found] of uses) {
      const name = fresh("w");

      const tests = found.map(({ reach }) =>
        // A guard can read a window that comes later. Count that use as reached.
        reach.flatMap((guard) => windowsIn(guard)).every((inner) => windows.has(inner.node))
          ? `${expr({ op: "and", args: reach }, inRow("t", windows))} = 'true'`
          : "1",
      );

      const reached = fresh("r");
      const within = outer.map((column) => `${column} AND `).join("");

      source = add(
        `SELECT t.*, ${within}max(${tests.join(" OR ")}) OVER () AS ${reached} FROM ${source} AS t`,
      );

      // A window can use another inside its own expressions.
      const parts = [node.partitionBy ?? { literal: null }, node.orderBy, node.window.value];
      const inner = withWindows(source, parts, windows, [...outer, reached]).source;

      const [p, o, v] = parts.map(
        (part) => `CASE WHEN ${reached} THEN ${expr(part, inRow("t", windows))} END`,
      );

      const inputs = add(`SELECT t.*, ${p} AS p, ${o} AS o, ${v} AS v FROM ${inner} AS t`);
      const ready = "(p IS NOT NULL AND o IS NOT NULL AND v IS NOT NULL)";

      const checked = add(`SELECT *, ${ready} AS ready,
        count(*) FILTER (WHERE ${ready}) OVER (PARTITION BY p, o) AS copies,
        ${node.window.distinct ? `row_number() OVER (PARTITION BY ${ready}, p, v ORDER BY ${position("o", "asc")}) = 1` : "1"} AS novel
        FROM ${inputs}`);

      const over = ` OVER (PARTITION BY p ORDER BY ${position("o", "asc")} ROWS UNBOUNDED PRECEDING)`;
      const message = "Window needs a unique order per partition";
      const columns = [...windows.values(), ...outer];
      const kept = columns.map((column) => `, ${column}`).join("");

      const totals = add(`SELECT row, original${kept}, ready,
        ${reduce(node.window, "v", "ready AND novel", over)} AS total
        FROM ${checked} WHERE ${unique(message)}`);

      source = add(`SELECT row, original${kept},
        CASE WHEN ready THEN ${reduced(node.window, "total")} END AS ${name} FROM ${totals}`);

      windows.set(node, name);
    }

    return { source, windows };
  }

  const project = (fields: Readonly<Record<string, Node>>, scope: Scope) =>
    object(Object.entries(fields).map(([name, node]) => [name, expr(node, scope)]));

  function relation({ from, steps, select }: RelationPlan): string {
    let rows = add(`SELECT row, row AS original FROM ${names.relation(from)}`);

    const each = (nodes: readonly Node[]) => {
      const { source, windows } = withWindows(rows, nodes);
      return { source: `${source} AS t`, scope: inRow("t", windows) };
    };

    for (const step of [...steps, { select }]) {
      if ("where" in step) {
        const { source, scope } = each([step.where]);
        rows = add(`SELECT row, original FROM ${source} WHERE ${expr(step.where, scope)} = 'true'`);
      } else if ("unnest" in step) {
        const { source, scope } = each([step.unnest]);

        const items = add(
          `SELECT row, original, ${expr(step.unnest, scope)} AS items FROM ${source}`,
        );

        rows =
          add(`SELECT json_set(row, ${pathText([step.as])}, json(items -> key)) AS row, original
          FROM (SELECT row, original, items, e.key AS key FROM ${items}, json_each(items) AS e)`);
      } else if ("limit" in step) {
        const { source, scope } = each(step.orderBy.map(({ node }) => node));
        const keys = step.orderBy.map((_, index) => `k${index}`);

        const keyed = add(
          `SELECT row, original, ${step.orderBy.map(({ node }, i) => `${expr(node, scope)} AS ${keys[i]}`).join(", ")} FROM ${source}`,
        );

        const counted = add(`SELECT *, count(*) OVER (PARTITION BY ${keys.join(", ")}) AS copies
          FROM ${keyed} WHERE ${keys.map((key) => `${key} IS NOT NULL`).join(" AND ")}`);

        const checked = add(
          `SELECT * FROM ${counted} WHERE ${unique("orderBy needs a unique order")}`,
        );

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

        const { source, scope } = each([
          ...keys.map(({ node }) => node),
          ...values.map(({ node }) => node.value),
        ]);

        const columns = [
          ...keys.map(({ node, column }) => `${expr(node, scope)} AS ${column}`),
          ...values.map(({ node, column }) => `${expr(node.value, scope)} AS ${column}`),
        ];

        const inputs = add(`SELECT ${columns.join(", ") || "1"} FROM ${source}`);

        const ready = [...keys, ...values]
          .map(({ column }) => `${column} IS NOT NULL`)
          .join(" AND ");

        const results = [
          ...keys.map(({ column }) => column),
          ...values.map(({ node, column }) => `${reduce(node, column, "1")} AS ${column}`),
        ];

        // Without keys, SQL also gives an empty input one group.
        const grouped =
          add(`SELECT ${results.join(", ") || "count(*)"} FROM ${inputs} WHERE ${ready || "1"}
          ${keys.length ? `GROUP BY ${keys.map(({ column }) => column).join(", ")}` : ""}`);

        const built = add(
          `SELECT ${object([
            ...keys.map(({ name, column }) => [name, column] as const),
            ...values.map(({ name, node, column }) => [name, reduced(node, column)] as const),
          ])} AS row FROM ${grouped}`,
        );

        rows = add(`SELECT row, row AS original FROM ${built}`);
      } else if ("latestBy" in step) {
        const { source, scope } = each([step.latestBy, step.orderBy]);

        const keyed = add(
          `SELECT row, original, ${expr(step.latestBy, scope)} AS k, ${expr(step.orderBy, scope)} AS o FROM ${source}`,
        );

        const ranked = add(`SELECT row, original, count(*) OVER (PARTITION BY k, o) AS copies,
          row_number() OVER (PARTITION BY k ORDER BY ${position("o", "desc")}) AS rank
          FROM ${keyed} WHERE k IS NOT NULL AND o IS NOT NULL`);

        const checked = add(
          `SELECT * FROM ${ranked} WHERE ${unique("latestBy needs a unique order")}`,
        );

        rows = add(`SELECT row, original FROM ${checked} WHERE rank = 1`);
      } else if ("extend" in step) {
        const fields = Object.entries(step.extend);
        const { source, scope } = each(fields.map(([, node]) => node));

        const valued = add(
          `SELECT row, original, ${fields.map(([, node], i) => `${expr(node, scope)} AS f${i}`).join(", ")} FROM ${source}`,
        );

        const extended = fields.reduce(
          (row, [name], i) =>
            `CASE WHEN f${i} = ${absent} THEN ${row} ELSE json_set(${row}, ${pathText([name])}, json(f${i})) END`,
          "row",
        );

        rows = add(
          `SELECT ${extended} AS row, original FROM ${valued} WHERE ${fields.map((_, i) => `f${i} IS NOT NULL`).join(" AND ") || "1"}`,
        );
      } else {
        const { source, scope } = each(Object.values(step.select));
        const selected = add(`SELECT ${project(step.select, scope)} AS row FROM ${source}`);
        rows = add(`SELECT row, row AS original FROM ${selected} WHERE row IS NOT NULL`);
      }
    }

    return rows;
  }

  const result = relation(root);
  return `WITH ${steps.join(",\n")} SELECT row FROM ${result}`;
}
