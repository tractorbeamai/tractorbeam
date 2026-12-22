import { expect, it } from "@effect/vitest";
import {
  Fn,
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

import { evaluate, pending, unavailable } from "./evaluate.ts";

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

const ratios = {
  kind: "table",
  id: "Ratios",
  schema: Schema.Struct({ amount: Schema.Finite, units: Schema.Finite }),
} as const;

it("division by zero is null and overflow fails", () => {
  const query = Query.from(ratios).select((r) => ({ price: Query.div(r.amount, r.units) }));

  const run = (amount: number, units: number) =>
    evaluate(query, new Map([[ratios.id, [{ amount, units }]]]), noCalls);

  expect(run(-5, -2)).toEqual([{ price: 2.5 }]);
  expect(run(1, 0)).toEqual([{ price: null }]);
  expect(run(0, -0)).toEqual([{ price: null }]);
  expect(() => run(Number.MAX_VALUE, 0.5)).toThrow(/finite/);
});

it("arithmetic and aggregate totals reject overflow", () => {
  const input = new Map([
    [
      ratios.id,
      [
        { amount: Number.MAX_VALUE, units: 2 },
        { amount: Number.MAX_VALUE, units: 3 },
      ],
    ],
  ]);

  const rows = Query.from(ratios);

  for (const query of [
    rows.select((r) => ({ value: Query.add(r.amount, r.amount) })),
    rows.select((r) => ({ value: Query.sub(r.amount, -Number.MAX_VALUE) })),
    rows.select((r) => ({ value: Query.mul(r.amount, r.units) })),
    rows.aggregate((r) => ({ value: Query.sum(r.amount) })),
    rows.select((r) => ({ value: Query.avg(r.amount).over({ orderBy: r.units }) })),
  ]) {
    expect(() => evaluate(query, input, noCalls)).toThrow(/finite/);
  }
});

it("a conditional does not evaluate the branch it skips", () => {
  const query = Query.from(ratios).select((r) => ({
    price: Query.when(eq(r.units, 0), 0).otherwise(Query.mul(r.amount, Number.MAX_VALUE)),
  }));

  expect(
    evaluate(
      query,
      new Map([
        [
          ratios.id,
          [
            { amount: 4, units: 0 },
            { amount: 1, units: 2 },
          ],
        ],
      ]),
      noCalls,
    ),
  ).toEqual([{ price: 0 }, { price: Number.MAX_VALUE }]);
});

it("a join can use a window computed on its input but cannot define one in its predicate", () => {
  const rows = Query.from(ratios);

  expect(() =>
    rows.leftJoin(ratios, (l, r) => eq(Query.count().over({ orderBy: l.amount }), r.units)),
  ).toThrow(/window.*join/i);

  expect(() =>
    rows.antiJoin(ratios, (l, r) =>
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

it("cosine similarity handles extreme scales and rejects undefined directions", () => {
  const vector = Schema.Array(Schema.Finite);

  const input = {
    kind: "table",
    id: "Vectors",
    schema: Schema.Struct({ x: vector, y: vector }),
  } as const;

  const query = Query.from(input).select((r) => ({ score: Query.cosineSimilarity(r.x, r.y) }));

  const score = (x: number[], y: number[]) =>
    evaluate(query, new Map([[input.id, [{ x, y }]]]), noCalls);

  expect(score([1e300, 0], [3e-300, 4e-300])).toEqual([{ score: 0.6 }]);
  expect(score([1, 2], [-2, 1])).toEqual([{ score: 0 }]);
  expect(() => score([1], [1, 0])).toThrow(/equal length/u);
  expect(() => score([0], [1])).toThrow(/nonzero/u);
  expect(() => score([], [])).toThrow(/nonzero/u);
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

    const ranges = { kind: "table", id: "Ranges", schema: Schema.Struct({ range }) } as const;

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
    const accepts = Schema.is(selected.schema);

    expect(rows.filter((r) => accepts({ ...r, text: "" }))).toEqual(
      expected.map(({ event }) => ({ event })),
    );

    expect(evaluate(selected, sources, noCalls)).toEqual(expected);
  },
);

it("a callback can use columns of its own row, including those from earlier steps", () => {
  const rows = Query.from(Pairs);
  type Row = Parameters<Parameters<typeof rows.where>[0]>[0];
  let captured!: Row;

  const kept = rows.where((r) => {
    captured = r;
    return isNotNull(r.a);
  });

  const query = kept
    .extend((r) => ({ c: r.b }))
    .where(() => eq(captured.a, captured.b))
    .select((r) => ({ a: captured.a, c: r.c }));

  expect(evaluate(query, new Map([[Pairs.id, pairs]]), noCalls)).toEqual([
    { a: 0, c: 0 },
    { a: 1, c: 1 },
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
    () => other.extend(() => ({ c: outer.a })),
    () => other.select(() => ({ row: outer })),
    () => other.select(() => ({ n: window() })),
    () => other.groupBy(() => ({ a: outer.a })).aggregate(() => ({ n: Query.count() })),
    () => other.aggregate(() => ({ n: total() })),
    () => other.orderBy(() => [Query.asc(Query.coalesce(outer.a, 0))]),
    () =>
      other.latestBy(
        (r) => Query.coalesce(r.a, 0),
        () => Query.coalesce(outer.b, 0),
      ),
    () => joined.where(() => isNull(outer.a)),
  ]) {
    expect(build, String(build)).toThrow(/belongs to another row/);
  }
});

it("a call that hasn't answered holds back the calls after it, and one that never will doesn't", () => {
  const Ids = { kind: "table", id: "Ids", schema: Schema.Struct({ id: Schema.Int }) } as const;
  const fn = (name: string) => Fn.make(name, { input: Schema.Int, output: Schema.Boolean });
  const Cheap = fn("Cheap");
  const Costly = fn("Costly");

  const run = (query: Parameters<typeof evaluate>[0], cheap: unknown) => {
    const asked: string[] = [];

    const rows = evaluate(query, new Map([[Ids.id, [{ id: 1 }]]]), (name) => {
      asked.push(name);
      return name === "Cheap" ? cheap : true;
    });

    return { asked, rows };
  };

  const ids = Query.from(Ids);
  const all = ids.where((r) => and(Cheap.call(r.id), Costly.call(r.id))).select((r) => r);
  const any = ids.where((r) => or(Cheap.call(r.id), Costly.call(r.id))).select((r) => r);
  const kept = [{ id: 1 }];

  for (const query of [all, any]) {
    expect(run(query, pending)).toEqual({ asked: ["Cheap"], rows: [] });
  }

  expect(run(all, unavailable)).toEqual({ asked: ["Cheap"], rows: [] });
  expect(run(any, unavailable)).toEqual({ asked: ["Cheap", "Costly"], rows: kept });
  expect(run(all, true)).toEqual({ asked: ["Cheap", "Costly"], rows: kept });
  expect(run(any, true)).toEqual({ asked: ["Cheap"], rows: kept });

  // Selected instead of filtered, `false` and "no value" differ.
  const flag = ids.select((r) => ({ ok: and(Cheap.call(r.id), Query.gt(r.id, 1)) }));
  expect(run(flag, unavailable).rows).toEqual([{ ok: false }]);
  expect(run(flag, pending).rows).toEqual([]);
});

it("every ranking operator rejects numbers mixed with bigints in either order", () => {
  const Versions = {
    kind: "table",
    id: "Versions",
    schema: Schema.Struct({
      key: Schema.Int,
      at: Schema.Union([Schema.Int, Schema.BigInt]),
    }),
  } as const;

  const versions = Query.from(Versions);
  const count = Query.count();

  const queries = [
    versions
      .latestBy(
        (r) => r.key,
        (r) => r.at,
      )
      .select((r) => r),
    versions
      .orderBy((r) => [Query.asc(r.at)])
      .limit(1)
      .select((r) => r),
    versions.select((r) => ({ n: count.over({ orderBy: r.at, partitionBy: r.key }) })),
  ];

  const mixed = [
    { key: 0, at: 1 },
    { key: 0, at: 1n },
  ];

  for (const query of queries) {
    for (const rows of [mixed, mixed.toReversed()]) {
      expect(() => evaluate(query, new Map([[Versions.id, rows]]), noCalls)).toThrow(/comparable/);
    }
  }
});
