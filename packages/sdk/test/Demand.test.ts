import { expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Schema from "effect/Schema";

import { demand } from "../src/internal/demand.ts";
import { evaluate, pending } from "../src/internal/evaluate.ts";
import type { AggregateNode, Node, RelationPlan } from "../src/internal/query.ts";
import { encode } from "../src/internal/value.ts";

type Step = RelationPlan["steps"][number];

// `unique` columns can order a window. Every column holds a number, a boolean or null.
type Column = { readonly path: readonly string[]; readonly unique: boolean };

const functions: Record<string, (value: unknown) => unknown> = {
  // Both keep distinct numbers distinct, so a call can order a window.
  Up: (value) => Number(value) + 10,
  Down: (value) => -Number(value),
  Even: (value) => Number(value) % 2 === 0,
  Pair: (value) => [Number(value), 1],
};

const memoKey = (name: string, value: unknown) => encode([name, value]);

const between = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

// Decodes a plan from a list of numbers. Exhausted choices read as zero, which
// picks the simplest option, so shrinking the list simplifies the plan.
function generate(choices: readonly number[]) {
  let next = 0;
  const pick = (n: number) => (choices[next++] ?? 0) % n;
  const item = <A>(items: readonly A[]) => items[pick(items.length)]!;

  function num(columns: readonly Column[], depth: number): Node {
    const column = (): Node => (columns.length ? { path: item(columns).path } : { literal: 1 });
    const inner = () => num(columns, depth - 1);

    switch (depth > 0 ? pick(8) : 0) {
      case 1:
      case 2:
        return { call: item(["Up", "Down"]), argument: inner() };
      case 3:
        return { op: item(["add", "sub", "greatest"] as const), args: [inner(), inner()] };
      case 4:
        return { op: "coalesce", args: [inner(), inner()] };
      case 5:
        return { op: "when", args: [bool(columns, depth - 1), inner(), inner()] };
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
      args: [num(columns, depth - 1), num(columns, depth - 1)],
    });

    switch (depth > 0 ? pick(5) : 0) {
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

  function relation(nested: number): RelationPlan {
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
          steps.push({ extend: { [name]: num(columns, 3) } });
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
            const join = item(["inner", "left", "semi", "anti"] as const);
            const right = relation(nested - 1);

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
            columns = join === "semi" || join === "anti" ? columns : both;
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
            steps.push(
              pick(2)
                ? { latestBy: num(columns, 2), orderBy: by }
                : { orderBy: [{ node: by, direction: "desc" }], limit: 2 },
            );
          }

          break;
        }
        default:
          steps.push({ distinct: true });
      }
    }

    return { from, steps, select: { x: num(columns, 3), y: num(columns, 2) } };
  }

  return relation(2);
}

const rows = Arbitrary.array(between(-2, 3), { maxLength: 5 });

it.prop(
  "demand finds each call the evaluator makes, as often as the evaluator makes it",
  {
    choices: Arbitrary.array(between(0, 839), { minLength: 30, maxLength: 120 }),
    left: rows,
    right: rows,
    unanswered: Arbitrary.array(between(0, 6), { maxLength: 4 }),
  },
  ({ choices, left, right, unanswered }) => {
    const plan = generate(choices);
    const table = (values: readonly number[]) => values.map((n, id) => ({ id, n }));

    const sources = new Map([
      ["T", table(left)],
      ["U", table(right)],
    ]);

    // Leaves some calls without an answer, chosen by key so equal calls agree.
    const answer = (name: string, value: unknown) => {
      const key = memoKey(name, value);
      const bucket = [...key].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 7;
      return unanswered.includes(bucket) ? pending : functions[name]!(value);
    };

    const called: string[] = [];

    evaluate(
      plan,
      sources,
      (name, value) => {
        called.push(encode({ key: memoKey(name, value), input: value }));
        return answer(name, value);
      },
      memoKey,
    );

    const demanded = demand(plan).flatMap(({ uses }) =>
      evaluate(uses, sources, answer, memoKey).map(encode),
    );

    expect(demanded.toSorted()).toEqual(called.toSorted());
  },
);

it.prop(
  "settling each level before the next makes only the calls that complete answers would",
  {
    choices: Arbitrary.array(between(0, 839), { minLength: 30, maxLength: 120 }),
    left: rows,
    right: rows,
    order: Arbitrary.array(between(0, 839), { maxLength: 40 }),
  },
  ({ choices, left, right, order }) => {
    const plan = generate(choices);
    const table = (values: readonly number[]) => values.map((n, id) => ({ id, n }));

    const sources = new Map([
      ["T", table(left)],
      ["U", table(right)],
    ]);

    const complete = new Set<string>();

    evaluate(plan, sources, (name, value) => {
      complete.add(memoKey(name, value));
      return functions[name]!(value);
    });

    const requested = new Set<string>();
    const answers = new Map<string, unknown>();

    const answer = (name: string, value: unknown) => {
      const key = memoKey(name, value);
      return answers.has(key) ? answers.get(key) : pending;
    };

    const levels = [...Map.groupBy(demand(plan), ({ level }) => level)].sort(([a], [b]) => a - b);

    // Answers one waiting call at a time, in any order, as workers do.
    for (let step = 0; ; step++) {
      const waiting = new Map<string, unknown>();

      for (const [, calls] of levels) {
        for (const { functionId, uses } of calls) {
          for (const use of evaluate(uses, sources, answer, memoKey)) {
            const { key, input } = use as { key: string; input: unknown };
            requested.add(key);

            if (!answers.has(key)) {
              waiting.set(key, functions[functionId]!(input));
            }
          }
        }

        if (waiting.size) {
          break;
        }
      }

      if (!waiting.size) {
        break;
      }

      const [key, value] = [...waiting][(order[step] ?? 0) % waiting.size]!;
      answers.set(key, value);
    }

    expect(requested).toEqual(complete);
  },
  // Few plans feed one call's answers into another through an aggregate or window.
  { arbitrary: { runs: 400 } },
);
