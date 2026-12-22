import { expect, it } from "@effect/vitest";
import { Pipeline } from "@tractorbeam/pipelines";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  choices,
  data,
  doubling,
  generate,
  L,
  normalize,
  R,
  sqlite,
} from "./internal/generatedQueries.ts";
import type { Engine } from "./internal/properties.ts";

export function suite<E>(name: string, engine: Engine<never, E>) {
  // SQLite is a second, independent implementation of the same relations. A
  // disagreement is a finding about one of them, decided against ENGINE.md.
  it.effect.prop(
    `${name}: generated queries return the same rows, with duplicates, as SQLite`,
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
          yield* service.evaluate(L.insert(left), { id: "left" });
          yield* service.evaluate(R.insert(right), { id: "right" });
          return yield* service.evaluate(generated.query);
        }).pipe(Effect.provide(engine(pipeline)), Effect.exit);

        if (Exit.isFailure(exit)) {
          expect.fail(`${context}\n\nThe engine failed: ${Cause.pretty(exit.cause)}`);
        }

        const expected = normalize(sqlite(generated.sql, left, right), generated.columns);
        expect(normalize(exit.value, generated.columns), context).toEqual(expected);

        expect(new Set(calls).size, `${context}\n\nDouble ran twice for one input`).toBe(
          calls.length,
        );
      }),
  );
}
