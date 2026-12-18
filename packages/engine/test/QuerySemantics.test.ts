import { expect, it } from "@effect/vitest";
import { layerMemory } from "@tractorbeam/engine";
import { Pipeline } from "@tractorbeam/sdk";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { choices, data, doubling, generate, L, normalize, R, sqlite } from "./generatedQueries.ts";

// SQLite is a second, independent implementation of the same relations. A
// disagreement is a finding about one of them, decided against ENGINE.md.
it.effect.prop(
  "generated queries return the same rows, with duplicates, as SQLite",
  { query: choices, left: data.left, right: data.right },
  ({ query, left, right }) =>
    Effect.gen(function* () {
      const generated = generate(query);
      const context = `${generated.text}\n\n${generated.sql}`;
      const { calls, Double } = doubling();

      const pipeline = Pipeline.make("Generated", {
        inboxes: [L, R],
        functions: [Double],
        outboxes: [],
      });

      const exit = yield* Effect.gen(function* () {
        const service = yield* pipeline;
        yield* service.append(L, "left", left);
        yield* service.append(R, "right", right);
        return yield* service.collect(generated.query);
      }).pipe(Effect.provide(layerMemory(pipeline)), Effect.exit);

      if (Exit.isFailure(exit)) {
        expect.fail(`${context}\n\nThe engine failed: ${Cause.pretty(exit.cause)}`);
      }

      const expected = normalize(sqlite(generated.sql, left, right), generated.columns);
      expect(normalize(exit.value, generated.columns), context).toEqual(expected);

      expect(new Set(calls).size, `${context}\n\nDouble ran twice for one input`).toBe(
        calls.length,
      );
    }),
  { arbitrary: { runs: 1000 } },
);
