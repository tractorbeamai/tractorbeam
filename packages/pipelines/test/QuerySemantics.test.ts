import { expect, it } from "@effect/vitest";
import {
  Inbox,
  Query,
  and,
  eq,
  isFailure,
  isNotNull,
  isNull,
  isSome,
  isSuccess,
  or,
} from "@tractorbeam/pipelines";
import * as Arbitrary from "effect/Arbitrary";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { evaluate } from "./evaluate.ts";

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

const Pairs = Inbox.make("Pairs", {
  schema: Schema.Struct({ a: nullable, b: nullable }),
});

const noCalls = () => expect.fail("A filter cannot dispatch work");

it("a join can use a window computed on its input but cannot define one in its predicate", () => {
  const ratios = Inbox.make("Ratios", {
    schema: Schema.Struct({ amount: Schema.Finite, units: Schema.Finite }),
  });

  const rows = Query.from(ratios);

  expect(() =>
    rows.leftJoin(ratios, (l, r) => eq(Query.count().over({ orderBy: l.amount }), r.units)),
  ).toThrow(/window.*join/i);

  expect(() =>
    rows.whereNotExists(ratios, (l, r) =>
      and(
        eq(l.units, r.units),
        eq(l.amount, Query.add(Query.count().over({ orderBy: r.units }), 1)),
      ),
    ),
  ).toThrow(/window.*join/i);

  const ranked = rows.select((r) => ({ rank: Query.count().over({ orderBy: r.amount }) }));

  const query = Query.from(ranked)
    .join(ratios, (l, r) => eq(l.rank, r.units))
    .select((r) => ({ amount: r.right.amount }));

  expect(
    evaluate(
      query,
      new Map([
        [
          ratios.id,
          [
            { amount: 7, units: 2 },
            { amount: 4, units: 3 },
          ],
        ],
      ]),
      noCalls,
    ),
  ).toEqual([{ amount: 7 }]);
});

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
          query = Query.from(rows.select((r) => ({ ...r, copy: r.a })))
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
        expect(pairs.filter(Schema.is(query.schema))).toEqual(allowed);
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

    const ranges = Inbox.make("Ranges", { schema: Schema.Struct({ range }) });

    const query = Query.from(ranges)
      .where((r) => isNotNull(r.range.start))
      .select((r) => r);

    const accepts = Schema.is(query.schema);
    expect(accepts({ range: { start: limit - 1, end: limit } })).toBe(true);
    expect(accepts({ range: { start: limit, end: limit } })).toBe(false);
    expect(accepts({ range: { start: -1, end: limit } })).toBe(false);
    expect(accepts({ range: { start: null, end: limit } })).toBe(false);

    const impossible = Query.from(ranges)
      .where((r) => eq(r.range.start, -1))
      .select((r) => ({ start: r.range.start }));

    expect(Schema.is(impossible.schema)({ start: -1 })).toBe(false);
  },
);

const Event = Schema.TaggedUnion({
  Completed: { outcome: Schema.Option(Schema.Result(Schema.String, Schema.String)) },
  Skipped: { reason: Schema.String },
});

const Events = Inbox.make("Events", { schema: Schema.Struct({ event: Event }) });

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
    const accepts = Schema.is(selected.schema);

    expect(rows.filter((r) => accepts({ ...r, text: "" }))).toEqual(
      expected.map(({ event }) => ({ event })),
    );

    expect(evaluate(selected, sources, noCalls)).toEqual(expected);
  },
);

it("a callback can use columns of its own row, including those from earlier steps", () => {
  const Lists = Inbox.make("Lists", {
    schema: Schema.Struct({ a: nullable, b: nullable, cs: Schema.Array(Schema.Int) }),
  });

  const rows = Query.from(Lists);
  type Row = Parameters<Parameters<typeof rows.where>[0]>[0];
  let captured!: Row;

  const kept = rows.where((r) => {
    captured = r;
    return isNotNull(r.a);
  });

  const query = kept
    .unnest((r) => ({ c: r.cs }))
    .where(() => eq(captured.a, captured.b))
    .select((r) => ({ a: captured.a, c: r.c }));

  const lists = pairs.map((pair) => ({ ...pair, cs: [7, 8] }));

  expect(evaluate(query, new Map([[Lists.id, lists]]), noCalls)).toEqual([
    { a: 0, c: 7 },
    { a: 0, c: 8 },
    { a: 1, c: 7 },
    { a: 1, c: 8 },
  ]);
});

it("columns of another row are rejected wherever they appear in a callback", () => {
  const rows = Query.from(Pairs);
  type Row = Parameters<Parameters<typeof rows.where>[0]>[0];
  let outer!: Row;

  rows.where((r) => {
    outer = r;
    return isNotNull(r.a);
  });

  const other = Query.from(Pairs);
  const joined = rows.crossJoin(Pairs);
  const total = () => Query.sum(outer.a);
  const window = () => Query.count().over({ orderBy: Query.coalesce(outer.a, 0) });

  for (const build of [
    () => other.where((r) => eq(r.a, outer.a)),
    () => other.where((r) => and(isNull(r.a), or(isNull(r.b), isNull(outer.b)))),
    () => other.join(Pairs, (_, right) => eq(right.a, outer.a)),
    () => rows.join(Pairs, (_, right) => eq(right.a, outer.a)),
    () => other.select(() => ({ row: outer })),
    () => other.select(() => ({ n: window() })),
    () => other.groupBy(() => ({ a: outer.a })).aggregate(() => ({ n: Query.count() })),
    () => other.aggregate(() => ({ n: total() })),
    () => other.orderBy(() => [Query.asc(Query.coalesce(outer.a, 0))]),
    () =>
      other.distinctOn(
        (r) => Query.coalesce(r.a, 0),
        () => [Query.desc(Query.coalesce(outer.b, 0))],
      ),
    () => joined.where(() => isNull(outer.a)),
  ]) {
    expect(build, String(build)).toThrow(/belongs to another row/);
  }
});
