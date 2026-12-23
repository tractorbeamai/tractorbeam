import { expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";

import { encode } from "../src/internal/query/value.ts";
import { demand } from "../src/internal/registration/demand.ts";
import { evaluate, pending, unavailable } from "./evaluate.ts";
import { between, choices, functions, generate, rows, tables } from "./generatedPlans.ts";

const memoKey = (name: string, value: unknown) => encode([name, value]);

it.prop(
  "demand finds each call the evaluator makes, as often as the evaluator makes it",
  {
    choices,
    left: rows,
    right: rows,
    unanswered: Arbitrary.array(between(0, 6), { maxLength: 4 }),
    ended: Arbitrary.array(between(0, 6), { maxLength: 4 }),
  },
  ({ choices, left, right, unanswered, ended }) => {
    const plan = generate(choices);
    const sources = tables(left, right);

    // Leaves some calls without an answer, chosen by key so equal calls agree.
    const answer = (name: string, value: unknown) => {
      const key = memoKey(name, value);
      const bucket = [...key].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 7;

      if (unanswered.includes(bucket)) {
        return pending;
      }

      return ended.includes(bucket) ? unavailable : functions[name]!(value);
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
    choices,
    left: rows,
    right: rows,
    order: Arbitrary.array(between(0, 839), { maxLength: 40 }),
  },
  ({ choices, left, right, order }) => {
    const plan = generate(choices);
    const sources = tables(left, right);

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
