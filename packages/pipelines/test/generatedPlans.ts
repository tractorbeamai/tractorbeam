import * as Arbitrary from "effect/Arbitrary";
import * as Schema from "effect/Schema";

import type { AggregateNode, Node, Plan } from "../src/internal/query/query.ts";
import { pending, unavailable } from "./evaluate.ts";

export const between = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

type Step = Plan["steps"][number];

// `unique` columns can order a window. Every column holds a number, a boolean or null.
type Column = { readonly path: readonly string[]; readonly unique: boolean };

export const functions: Record<string, (value: unknown) => unknown> = {
  // Both keep distinct numbers distinct, so a call can order a window.
  Up: (value) => Number(value) + 10,
  Down: (value) => -Number(value),
  Even: (value) => Number(value) % 2 === 0,
  Pair: (value) => [Number(value), 1],
};

// Typed queries never do arithmetic on null.
const number = (value: Node): Node => ({ op: "coalesce", args: [value, { literal: 0 }] });

// Decodes a plan from a list of numbers. Exhausted choices read as zero, which
// picks the simplest option, so shrinking the list simplifies the plan.
export function generate(choices: readonly number[]) {
  let next = 0;
  const pick = (n: number) => (choices[next++] ?? 0) % n;
  const item = <A>(items: readonly A[]) => items[pick(items.length)]!;

  function num(columns: readonly Column[], depth: number): Node {
    const column = (): Node => (columns.length ? { path: item(columns).path } : { literal: 1 });
    const inner = () => num(columns, depth - 1);
    const present = () => number(inner());

    switch (depth > 0 ? pick(8) : 0) {
      case 1:
      case 2:
        return { call: item(["Up", "Down"]), argument: inner() };
      case 3:
        return { op: item(["add", "sub", "greatest"] as const), args: [present(), present()] };
      case 4:
        return { op: "coalesce", args: [inner(), inner()] };
      case 5:
        return { op: "caseWhen", args: [bool(columns, depth - 1), inner(), inner()] };
      case 6:
        return window(columns, depth) ?? column();
      case 7:
        return { literal: item([null, 0, 1, 2]) };
      default:
        return column();
    }
  }

  function bool(columns: readonly Column[], depth: number): Node {
    const compared = (): Node => ({
      op: item(["gt", "eq", "lte"] as const),
      args: [number(num(columns, depth - 1)), number(num(columns, depth - 1))],
    });

    switch (depth > 0 ? pick(6) : 0) {
      case 1:
        return { call: "Even", argument: num(columns, depth - 1) };
      case 2:
      case 3:
        return {
          op: item(["and", "or"] as const),
          args: Array.from({ length: 2 + pick(2) }, () => bool(columns, depth - 1)),
        };
      case 4:
        return { op: "isNotNull", args: [num(columns, depth - 1)] };
      case 5:
        return {
          op: "inArray",
          args: [
            num(columns, depth - 1),
            ...Array.from({ length: pick(3) }, () => ({ literal: pick(4) - 1 })),
          ],
        };
      default:
        return compared();
    }
  }

  const aggregate = (columns: readonly Column[], depth: number): AggregateNode => ({
    op: item(["count", "sum", "min"] as const),
    value: num(columns, depth),
    distinct: false,
  });

  function order(columns: readonly Column[]): Node | undefined {
    const unique = columns.filter((column) => column.unique);

    if (unique.length) {
      const node: Node = { path: item(unique).path };
      return pick(2) ? { call: "Up", argument: node } : node;
    }

    return undefined;
  }

  function window(columns: readonly Column[], depth: number): Node | undefined {
    const orderBy = order(columns);

    return (
      orderBy && {
        window: aggregate(columns, depth - 1),
        orderBy,
        ...(pick(2) && { partitionBy: num(columns, depth - 1) }),
      }
    );
  }

  function query(nested: number): Plan {
    const from = item(["T", "U"]);

    let columns: readonly Column[] = [
      { path: ["id"], unique: true },
      { path: ["n"], unique: false },
    ];

    const steps: Step[] = [];

    for (let count = pick(4), i = 0; i < count; i++) {
      const name = `s${i}`;

      switch (pick(8)) {
        case 0:
          steps.push({ where: bool(columns, 3) });
          break;
        case 1:
          // Adds a column to the row, whose own columns include the sides of a join.
          steps.push({
            select: {
              ...Object.fromEntries(columns.map(({ path: [top] }) => [top!, { path: [top!] }])),
              [name]: num(columns, 3),
            },
          });

          columns = [...columns, { path: [name], unique: false }];
          break;
        case 2: {
          const [id] = columns.filter((column) => column.unique);

          steps.push({
            select: {
              a: num(columns, 3),
              b: num(columns, 2),
              ...(id && { id: { path: id.path } }),
            },
          });

          columns = [
            { path: ["a"], unique: false },
            { path: ["b"], unique: false },
            ...(id ? [{ path: ["id"], unique: true }] : []),
          ];

          break;
        }
        case 3:
          steps.push({
            groupBy: pick(4) ? { g: num(columns, 2) } : {},
            aggregate: { m: aggregate(columns, 2) },
          });

          // A global aggregate has no key, and only its metric is always there.
          columns = [{ path: ["m"], unique: false }];
          break;
        case 4:
          if (nested) {
            const join = item(["inner", "left", "exists", "notExists"] as const);
            const right = query(nested - 1);

            const under = (side: string, of: readonly Column[]) =>
              of.map(({ path }) => ({ path: [side, ...path], unique: false }));

            const both = [
              ...under("left", columns),
              ...under(
                "right",
                Object.keys(right.select).map((key) => ({ path: [key], unique: false })),
              ),
            ];

            steps.push({ join, right, on: bool(both, 2) });
            columns = join === "exists" || join === "notExists" ? columns : both;
          }

          break;
        case 5:
          steps.push({ unnest: { call: "Pair", argument: num(columns, 2) }, as: name });

          columns = [
            ...columns.map((column) => ({ ...column, unique: false })),
            { path: [name], unique: false },
          ];

          break;
        case 6: {
          const by = order(columns);

          if (by) {
            const grouped = pick(2);
            const direction = item(["desc", "asc"] as const);
            const orderBy = [{ node: by, direction, type: "number" } as const];
            steps.push(grouped ? { distinctOn: num(columns, 2), orderBy } : { orderBy, limit: 2 });
          }

          break;
        }
        default:
          steps.push({ distinct: true });
      }
    }

    return { from, steps, select: { x: num(columns, 3), y: num(columns, 2) } };
  }

  return query(2);
}

export const choices = Arbitrary.array(between(0, 839), { minLength: 30, maxLength: 120 });
export const rows = Arbitrary.array(between(-2, 3), { maxLength: 5 });

export const partial = {
  choices,
  left: rows,
  right: rows,
  unanswered: Arbitrary.array(between(0, 6), { maxLength: 4 }),
  ended: Arbitrary.array(between(0, 6), { maxLength: 4 }),
};

// Choose by key so repeated calls agree even when a result is missing.
export function partialAnswers(
  memoKey: (name: string, value: unknown) => string,
  unanswered: readonly number[],
  ended: readonly number[],
) {
  return (name: string, value: unknown) => {
    const key = memoKey(name, value);
    const bucket = [...key].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 7;

    if (unanswered.includes(bucket)) {
      return pending;
    }

    return ended.includes(bucket) ? unavailable : functions[name]!(value);
  };
}

export const tables = (left: readonly number[], right: readonly number[]) => {
  const table = (values: readonly number[]) => values.map((n, id) => ({ id, n }));

  return new Map([
    ["T", table(left)],
    ["U", table(right)],
  ]);
};
