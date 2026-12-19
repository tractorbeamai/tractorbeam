import { expect, it } from "@effect/vitest";
import { layerMemory } from "@tractorbeam/engine";
import {
  Pipeline,
  Query,
  and,
  eq,
  isFailure,
  isNotNull,
  isNull,
  isSome,
  isSuccess,
  or,
} from "@tractorbeam/sdk";
import * as Arbitrary from "effect/Arbitrary";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { evaluate } from "../src/internal/evaluate.ts";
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
);

const operations = Arbitrary.array(
  Arbitrary.schema(
    Schema.Literals([
      "present",
      "absent",
      "zero",
      "both",
      "either",
      "swap",
      "alias",
      "join",
      "unmatched",
    ]),
  ),
  { minLength: 1, maxLength: 12 },
);

const values = [null, 0, 1];
const pairs = values.flatMap((a) => values.map((b) => ({ a, b })));
const nullable = Schema.NullOr(Schema.Int);

const Pairs = {
  kind: "table",
  id: "Pairs",
  schema: Schema.Struct({ a: nullable, b: nullable }),
} as const;

const noCalls = () => expect.fail("A filter cannot dispatch work");

it.prop(
  "narrowing follows the selected column through generated query chains",
  [operations],
  ([steps]) => {
    type Column = Schema.Schema<number | null>;
    let query: Query.Query<{ a: Column; b: Column }> = Query.from(Pairs).select((r) => r);
    let expected = pairs;
    const sources = new Map([[Pairs.id, pairs]]);

    for (const step of steps) {
      const rows = Query.from(query);

      switch (step) {
        case "present":
          query = rows.where((r) => isNotNull(r.a)).select((r) => r);
          expected = expected.filter((r) => r.a !== null);
          break;
        case "absent":
          query = rows.where((r) => isNull(r.b)).select((r) => r);
          expected = expected.filter((r) => r.b === null);
          break;
        case "zero":
          query = rows.where((r) => eq(r.a, 0)).select((r) => r);
          expected = expected.filter((r) => r.a === 0);
          break;
        case "unmatched":
          query = rows
            .leftJoin(Pairs, (l, r) => and(eq(l.a, r.a), eq(r.a, 0), eq(r.b, 0)))
            .where((r) => isNull(r.right.a))
            .select((r) => ({ a: r.right.a, b: r.left.b }));

          expected = expected.filter((r) => r.a !== 0).map((r) => ({ a: null, b: r.b }));
          break;
        case "both":
          query = rows.where((r) => and(isNotNull(r.a), isNotNull(r.b))).select((r) => r);
          expected = expected.filter((r) => r.a !== null && r.b !== null);
          break;
        case "either":
          query = rows.where((r) => or(isNull(r.a), isNotNull(r.a))).select((r) => r);
          break;
        case "swap":
          query = rows.select((r) => ({ a: r.b, b: r.a }));
          expected = expected.map((r) => ({ a: r.b, b: r.a }));
          break;
        case "alias":
          query = rows
            .extend((r) => ({ copy: r.a }))
            .where((r) => isNotNull(r.copy))
            .select((r) => ({ a: r.copy, b: r.b }));

          expected = expected.filter((r) => r.a !== null);
          break;
        case "join":
          query = rows
            .leftJoin(Pairs, (l, r) => and(eq(l.a, r.a), eq(r.b, 0)))
            .where((r) => eq(r.right.a, 0))
            .select((r) => ({ a: r.right.a, b: r.left.b }));

          expected = expected.filter((r) => r.a === 0);
          break;
      }

      expect(evaluate(query, sources, noCalls)).toEqual(expected);

      if (expected.length) {
        const allowed = pairs.filter(({ a, b }) => expected.some((r) => r.a === a && r.b === b));
        expect(pairs.filter(Schema.is(query[Query.Plan]))).toEqual(allowed);
      }
    }
  },
);

it.prop(
  "narrowing preserves checks on the enclosing struct and nullable field",
  {
    limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  },
  ({ limit }) => {
    const range = Schema.Struct({
      start: Schema.NullOr(Schema.Int).check(Schema.makeFilter((n) => n === null || n >= 0)),
      end: Schema.Int,
    }).check(Schema.makeFilter((r) => r.start === null || r.start < r.end));

    const ranges = { kind: "table", id: "Ranges", schema: Schema.Struct({ range }) } as const;

    const query = Query.from(ranges)
      .where((r) => isNotNull(r.range.start))
      .select((r) => r);

    const accepts = Schema.is(query[Query.Plan]);
    expect(accepts({ range: { start: limit - 1, end: limit } })).toBe(true);
    expect(accepts({ range: { start: limit, end: limit } })).toBe(false);
    expect(accepts({ range: { start: -1, end: limit } })).toBe(false);
    expect(accepts({ range: { start: null, end: limit } })).toBe(false);

    const impossible = Query.from(ranges)
      .where((r) => eq(r.range.start, -1))
      .select((r) => ({ start: r.range.start }));

    expect(Schema.is(impossible[Query.Plan])({ start: -1 })).toBe(false);
  },
);

const Event = Schema.TaggedUnion({
  Completed: { outcome: Schema.Option(Schema.Result(Schema.String, Schema.String)) },
  Skipped: { reason: Schema.String },
});

const Events = { kind: "table", id: "Events", schema: Schema.Struct({ event: Event }) } as const;

it.prop(
  "nested native outcomes keep their branch and payload through projections",
  {
    events: Arbitrary.array(Arbitrary.schema(Event), { maxLength: 12 }),
    success: Arbitrary.schema(Schema.Boolean),
    depth: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))),
  },
  ({ events, success, depth }) => {
    const rows = [
      ...events,
      Event.cases.Skipped.make({ reason: "skip" }),
      Event.cases.Completed.make({ outcome: Option.none() }),
      Event.cases.Completed.make({ outcome: Option.some(Result.succeed("")) }),
      Event.cases.Completed.make({ outcome: Option.some(Result.fail("")) }),
    ].map((event) => ({ event }));

    let present = Query.from(Events)
      .where((r) => eq(r.event._tag, "Completed"))
      .pipe((q) => q.where((r) => isSome(r.event.outcome)))
      .select((r) => r);

    for (let i = 0; i < depth; i++) {
      present = Query.from(present).select((r) => r);
    }

    const terminal = Query.from(present);

    const selected = success
      ? terminal
          .where((r) => isSuccess(r.event.outcome.value))
          .select((r) => ({ event: r.event, text: r.event.outcome.value.success }))
      : terminal
          .where((r) => isFailure(r.event.outcome.value))
          .select((r) => ({ event: r.event, text: r.event.outcome.value.failure }));

    const expected = rows.flatMap(({ event }) => {
      if (event._tag === "Skipped" || Option.isNone(event.outcome)) {
        return [];
      }

      const result = event.outcome.value;

      if (Result.isSuccess(result) !== success) {
        return [];
      }

      return [{ event, text: Result.isSuccess(result) ? result.success : result.failure }];
    });

    const sources = new Map([[Events.id, rows]]);
    const accepts = Schema.is(selected[Query.Plan]);

    expect(rows.filter((r) => accepts({ ...r, text: "" }))).toEqual(
      expected.map(({ event }) => ({ event })),
    );

    expect(evaluate(selected, sources, noCalls)).toEqual(expected);
  },
);
