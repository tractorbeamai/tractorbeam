import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "@effect/vitest";
import { Inbox, Query } from "@tractorbeam/pipelines";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";

import { Plan, view } from "../src/internal/query/query.ts";
import { encode, parse, stringify } from "../src/internal/query/value.ts";
import { Build, policyTables, tokenBucket } from "../src/internal/scheduling/policy.ts";
import {
  cells,
  compile,
  fromCells,
  noSteps,
  quoted,
  render,
  type Columns,
  type Kind,
} from "../src/internal/storage/query.ts";
import { Storage as Stored } from "../src/internal/storage/storage.ts";
import { evaluate, pending, unavailable } from "./evaluate.ts";
import { generate, partial, partialAnswers, tables } from "./generatedPlans.ts";
import { Storage, table } from "./sqlite.ts";

it.prop(
  "SQL gives a plan the rows the evaluator gives, while some calls wait",
  partial,
  ({ choices, left, right, unanswered, ended }) => {
    const plan = generate(choices);
    const sources = tables(left, right);
    const recorded = new Map<string, { name: string; value: unknown }>();
    const memoKey = (name: string, value: unknown) => stringify([name, value]);
    const lookup = partialAnswers(memoKey, unanswered, ended);

    const answer = (name: string, value: unknown) => {
      const result = lookup(name, value);

      if (result !== pending) {
        recorded.set(memoKey(name, value), {
          name,
          value: result === unavailable ? undefined : result,
        });
      }

      return result;
    };

    const expected = evaluate(plan, sources, answer, memoKey);
    const db = new DatabaseSync(":memory:");

    try {
      db.exec("CREATE TABLE T (id REAL, n REAL); CREATE TABLE U (id REAL, n REAL)");
      db.exec("CREATE TABLE answers (name TEXT, key TEXT, value TEXT)");

      for (const [name, source] of sources) {
        for (const row of source) {
          db.prepare(`INSERT INTO ${name} VALUES (?, ?)`).run(row.id, row.n);
        }
      }

      for (const [key, { name, value }] of recorded) {
        db.prepare("INSERT INTO answers VALUES (?, ?, ?)").run(
          name,
          key,
          value === undefined ? null : stringify(value),
        );
      }

      const statement = compile(plan, {
        source: (name) => ({
          sql: name,
          steps: noSteps,
          columns: new Map([
            ["id", "number"],
            ["n", "number"],
          ]),
        }),
        answers: (name) => ({
          sql: `(SELECT key, value FROM answers WHERE name = '${name}')`,
          columns: new Map(),
          steps: noSteps,
        }),
        key: (name) => ({ prefix: [name] }),
      });

      const actual = db
        .prepare(`SELECT ${cells(statement.columns, "t")} AS row FROM (${render(statement)}) AS t`)
        .all();

      const parsed = actual.map(({ row }) => {
        const found = parse(String(row)) as readonly unknown[];
        return encode(fromCells(found, statement.columns));
      });

      // The evaluator can leave a computed field undefined, which JSON omits.
      const plain = expected.map((row) => encode(parse(stringify(row))));
      expect(parsed.toSorted()).toEqual(plain.toSorted());
    } finally {
      db.close();
    }
  },
  { timeout: 30_000, arbitrary: { runs: 400 } },
);

const huge = Number.MAX_VALUE;
const Size = Schema.Literals([0, 1, -2, 0.1, 0.2, huge, -huge]);

const Row = Schema.Struct({
  id: Schema.Int,
  x: Size,
  y: Size,
  n: Schema.NullOr(Size),
  far: Schema.Literals([1e21, 1e-7, 2 ** 53, 32.65765990967267]),
  // As text, 9 sorts after 10 and -3 after -20.
  big: Schema.Literals([0n, 9n, 10n, -3n, -20n, -21n, 2n ** 70n]),
  s: Schema.Literals(["", "a", "9", "10", "é", 'q"\\', "\0"]),
  flag: Schema.Boolean,
  option: Schema.Int.pipe(Schema.NullOr, Schema.Option),
  result: Schema.Result(Schema.Int, Schema.String),
  o: Schema.Struct({
    maybe: Schema.optionalKey(Schema.String),
    gap: Schema.optionalKey(Schema.Int),
    text: Schema.String.pipe(Schema.NullOr, Schema.optional),
  }),
  // An order that mixes both kinds of number fails, and otherwise works for either.
  either: Schema.Literals([1, 2, 10, 9n, 10n]),
  at: Schema.DateTimeUtc,
  bytes: Schema.Uint8Array,
});

const vectors = Schema.Struct({
  id: Schema.Int,
  v: Schema.Array(Schema.Literals([0, 1, -2.5, 1e200])).check(Schema.isMaxLength(2)),
});

const items = table("items", Row);
const points = table("points", vectors);
const q = () => Query.from(items);

function runInObject(
  query: Query.Query<any>,
  tables: Record<string, readonly Record<string, unknown>[]>,
) {
  const db = new DatabaseSync(":memory:", {
    limits: { exprDepth: 100, functionArg: 32, sqlLength: 100_000 },
  });

  try {
    const sources = new Map<string, Columns>();

    for (const [name, rows] of Object.entries(tables)) {
      const columns = new Map<string, Kind>();

      for (const [key, v] of Object.entries(rows[0]!)) {
        const type = typeof v;
        columns.set(key, type === "number" || type === "boolean" ? type : "json");
      }

      sources.set(name, columns);
      db.exec(`CREATE TABLE ${quoted(name)} (${[...columns.keys()].map(quoted).join(", ")})`);

      for (const row of rows) {
        db.prepare(
          `INSERT INTO ${quoted(name)} VALUES (${[...columns].map(() => "?").join(", ")})`,
        ).run(
          ...[...columns].map(([key, kind]) =>
            kind === "json" ? stringify(row[key]) : Number(row[key]),
          ),
        );
      }
    }

    const sql = compile(query[Plan], {
      source: (name) => ({
        sql: quoted(name),
        columns: sources.get(name)!,
        steps: noSteps,
        partial: true,
        handwritten: true,
      }),
      answers: (name) => ({ sql: name, columns: new Map(), steps: noSteps }),
      key: (name) => ({ prefix: [name] }),
    });

    db.exec(`CREATE VIEW results AS ${render(sql)}`);
    return db
      .prepare(`SELECT ${cells(sql.columns, "t")} AS row FROM results AS t ORDER BY row`)
      .all()
      .map(({ row }) => fromCells(parse(String(row)) as readonly unknown[], sql.columns));
  } finally {
    db.close();
  }
}

it("SQL rejects overflow in arithmetic, totals and running averages", () => {
  const input = {
    items: [
      { id: 1, x: huge, y: -huge },
      { id: 2, x: huge, y: -huge },
    ],
  };

  for (const query of [
    q().select((r) => ({ value: Query.sub(r.x, r.y) })),
    q().aggregate((r) => ({ value: Query.sum(r.x) })),
    q().select((r) => ({ value: Query.avg(r.x).over({ orderBy: r.id }) })),
  ]) {
    expect(() => runInObject(query, input)).toThrow(/finite/);
  }
});

it("SQL computes cosine similarity even when squaring would overflow or underflow", () => {
  const vector = Schema.Array(Schema.Finite);
  const input = Inbox.make("vectors", { schema: Schema.Struct({ x: vector, y: vector }) });
  const query = Query.from(input).select((r) => ({ score: Query.cosineSimilarity(r.x, r.y) }));

  expect(runInObject(query, { vectors: [{ x: [1e300, 0], y: [3e-300, 4e-300] }] })).toEqual([
    { score: 0.6 },
  ]);
});

it("runs four dependent windows under Durable Object SQL limits", () => {
  const query = q().select(({ id }) => {
    const order = { orderBy: id };
    const sum = Query.sum(id).over(order);
    const n = Query.count(sum).over(order);
    const y = Query.count(n).over(order);
    return { x: Query.count(y).over(order), y };
  });

  expect(runInObject(query, { items: [{ id: 3 }, { id: 1 }, { id: 2 }] })).toEqual([
    { x: 1, y: 1 },
    { x: 2, y: 2 },
    { x: 3, y: 3 },
  ]);
});

it("computes the token bucket refill under Durable Object SQL limits", () => {
  const request = Schema.Struct({ tokens: Schema.Int });
  const sources = policyTables("quota", request);

  const bucket = tokenBucket<typeof request.fields>({
    limit: 4,
    window: 1000,
    tokens: (d) => d.tokens,
  });

  const [query] = bucket[Build](sources);

  // Three tokens spent at 1000 leave one. The next token arrives at 1250.
  expect(
    runInObject(query!, {
      [sources.batch.id]: [{ request: { tokens: 2 } }],
      [sources.physicalCalls.id]: [
        {
          sequence: 1,
          physicalCallId: "a",
          startedAt: 1000,
          members: [{ request: { tokens: 1 } }, { request: { tokens: 1 } }],
        },
        {
          sequence: 2,
          physicalCallId: "b",
          startedAt: 1000,
          members: [{ request: { tokens: 1 } }],
        },
      ],
    }),
  ).toEqual([{ fits: true, readyAt: 1250 }]);
});

it("runs long predicates and arithmetic under Durable Object SQL limits", () => {
  const query = q().select((r) => {
    const terms = Array.from({ length: 12 }, (_, i) => Query.gt(r.id, i));
    const sum = terms.reduce((total) => Query.add(total, 1), Query.add(r.id, 1));

    return { every: Query.and(r.flag, ...terms), sum };
  });

  expect(
    runInObject(query, {
      items: [
        { id: 12, flag: true, x: huge },
        { id: 11, flag: true, x: 3 },
        { id: 12, flag: false, x: huge },
      ],
    }),
  ).toEqual([
    { every: false, sum: 24 },
    { every: false, sum: 25 },
    { every: true, sum: 25 },
  ]);
});

// Rows with 40 more columns, which their type leaves out.
const wide = () =>
  Query.from(
    q().select((r) => ({
      ...r,
      ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`c${i}`, r.id])),
    })),
  ) as unknown as ReturnType<typeof q>;

const queries: Record<string, Query.Query<any>> = {
  "whole rows": q().select((r) => ({ r })),
  add: q().select((r) => ({ v: Query.add(r.x, r.y) })),
  mul: q().select((r) => ({ v: Query.mul(r.x, r.y) })),
  div: q().select((r) => ({ v: Query.div(r.x, r.y) })),
  "other numbers": q().select((r) => ({
    ceil: Query.ceil(r.x),
    greatest: Query.greatest(r.x, r.y),
    coalesce: Query.coalesce(r.n, r.x),
  })),
  "an overflow only in a fallback that is read": q().select((r) => ({
    v: Query.coalesce(r.n, Query.mul(r.x, 1e300)),
  })),
  predicates: q().select((r) => ({
    lt: Query.lt(r.x, r.y),
    lte: Query.lte(r.x, r.y),
    text: Query.eq(r.s, "10"),
    or: Query.or(r.flag, Query.gt(r.x, 0)),
    isNull: Query.isNull(r.n),
    present: Query.isNotNull(r.o.maybe),
  })),
  lists: q().select((r) => ({
    numbers: Query.inArray(r.n, [0, 1, 2]),
    text: Query.inArray(r.s, ["10", "a"]),
    flag: Query.inArray(r.flag, [true]),
    none: Query.inArray(r.x, []),
  })),
  cases: q().select((r) => ({
    text: Query.caseWhen(r.flag, "yes").else(r.s),
    number: Query.caseWhen(Query.gt(r.x, 0), r.x).else(null),
    nested: Query.caseWhen(r.flag, true).else(Query.caseWhen(Query.isNull(r.n), "none").else(r.n)),
  })),
  "an overflow only in the branch taken": q().select((r) => ({
    v: Query.caseWhen(Query.lt(r.x, 1), Query.mul(r.x, 1e300)).else(null),
  })),
  "a window that overflows, in either branch": q().select((r) => ({
    v: Query.caseWhen(r.flag, 0).else(Query.sum(Query.mul(r.x, 10)).over({ orderBy: r.id })),
  })),
  option: q()
    .where((r) => Query.isSome(r.option))
    .select((r) => ({ v: r.option.value, option: r.option })),
  failure: q()
    .where((r) => Query.isFailure(r.result))
    .select((r) => ({ v: r.result.failure })),
  distinct: q()
    .select((r) => ({ option: r.option, maybe: r.o.maybe, far: r.far, big: r.big }))
    .distinct(),
  groups: q()
    .groupBy((r) => ({ s: r.s, maybe: r.o.maybe }))
    .aggregate((r) => ({
      rows: Query.count(),
      present: Query.count(r.n),
      sizes: Query.count(Query.distinct(r.x)),
      least: Query.min(r.n),
      most: Query.max(r.x),
      ids: Query.arrayAgg(r.id),
      flags: Query.arrayAgg(Query.distinct(r.flag)),
    })),
  "text order": q()
    .orderBy((r) => [Query.asc(r.s), Query.desc(r.id)])
    .limit(3)
    .select((r) => ({ id: r.id })),
  "number order, if unique": q()
    .orderBy((r) => [Query.desc(r.x)])
    .limit(2)
    .select((r) => ({ id: r.id })),
  "bigint order": q()
    .orderBy((r) => [Query.desc(r.big), Query.asc(r.id)])
    .limit(3)
    .select((r) => ({ id: r.id })),
  "latest bigint, if unique": q()
    .distinctOn(
      (r) => r.flag,
      (r) => [Query.desc(r.big)],
    )
    .select((r) => ({ id: r.id })),
  "windows by bigint, if unique": q().select((r) => ({
    id: r.id,
    ids: Query.arrayAgg(r.id).over({ orderBy: r.big }),
  })),
  "a window with ties, even in an unread fallback": q().select((r) => ({
    v: Query.coalesce(r.n, Query.count().over({ orderBy: r.x })),
  })),
  "a window that overflows, even in an unread fallback": q().select((r) => ({
    v: Query.coalesce(
      r.n,
      Query.coalesce(Query.sum(Query.mul(r.x, 10)).over({ orderBy: r.id }), 0),
    ),
  })),
  "a window inside a window, even in an unread fallback": q().select((r) => ({
    v: Query.coalesce(
      r.n,
      Query.count(Query.count().over({ orderBy: r.y })).over({ orderBy: r.id }),
    ),
  })),
  "windows over absent values": q().select((r) => ({
    sum: Query.sum(r.o.gap).over({ orderBy: r.id }),
    count: Query.count(r.o.gap).over({ orderBy: r.id }),
  })),
  "order by numbers or bigints": q()
    .orderBy((r) => [Query.desc(r.either)])
    .limit(2)
    .select((r) => ({ id: r.id })),
  "latest number or bigint": q()
    .distinctOn(
      (r) => Query.eq(r.id, r.id),
      (r) => [Query.desc(r.either)],
    )
    .select((r) => ({ id: r.id })),
  "windows by numbers or bigints": q().select((r) => ({
    ids: Query.arrayAgg(r.id).over({ orderBy: r.either }),
  })),
  "distinct windows": q().select((r) => ({
    id: r.id,
    texts: Query.arrayAgg(Query.distinct(r.s)).over({ orderBy: r.id, partitionBy: r.flag }),
  })),
  "left join": q()
    .leftJoin(items, (a, b) => Query.and(Query.eq(a.s, b.s), Query.lt(a.id, b.id)))
    .select((r) => ({ a: r.left.id, b: r.right.id, o: r.right.o, big: r.right.big })),
  // Too wide to keep every column apart, so the compiler packs each side into one.
  "a wide join of a join": wide()
    .leftJoin(items, (a, b) => Query.eq(a.s, b.s))
    .leftJoin(
      wide().select((r) => r),
      (pair, c) => Query.eq(pair.left.id, c.id),
    )
    .select((r) => ({
      a: r.left.left.id,
      b: r.left.right.id,
      c: r.right.id,
      big: r.left.right.big,
    })),
  "a missing field reads as null and stays missing in its object": q().select((r) => ({
    ...r,
    again: r.o.maybe,
    all: r.o.text,
    small: Query.lt(Query.coalesce(r.o.gap, 0), 1),
    isNull: Query.isNull(r.o.maybe),
    isNotNull: Query.isNotNull(r.o.text),
    either: Query.caseWhen(r.flag, r.o.maybe).else(null),
  })),
  "a missing field that is known to be null": q()
    .where((r) => Query.isNull(r.o.maybe))
    .select((r) => ({ o: r.o, maybe: r.o.maybe })),
  "a missing field that is known to be present": q()
    .where((r) => Query.and(Query.isNotNull(r.o.gap), Query.isNotNull(r.o.text)))
    .select((r) => ({ o: r.o, next: Query.add(r.o.gap, 1), text: r.o.text })),
  "missing values in a list": q().aggregate((r) => ({ all: Query.arrayAgg(r.o.gap) })),
  "columns whose names differ by case": Query.from(
    q()
      .select((r) => ({ a: r.id, A: r.x, "^a": r.y, _tb0: r.s, _TB0: r.flag }))
      .distinct(),
  )
    .leftJoin(
      q()
        .groupBy((r) => ({ k: r.id, K: r.x }))
        .aggregate((r) => ({ n: Query.sum(r.id), N: Query.sum(r.y) })),
      (l, r) => Query.eq(l.a, r.k),
    )
    .select(({ left, right }) => ({
      ...left,
      right,
      run: Query.count(right.N).over({ orderBy: left.a, partitionBy: left.A }),
    })),
  vectors: Query.from(points)
    .crossJoin(points)
    .select((r) => ({ v: Query.cosineSimilarity(r.left.v, r.right.v) })),
  unnest: Query.from(points)
    .unnest((r) => ({ item: r.v }))
    .select((r) => ({ id: r.id, item: r.item })),
};

// Sums can differ in their last digits.
const rounded = (row: object) =>
  Rec.map(row as Record<string, unknown>, (value) =>
    typeof value === "number" && Math.abs(value) < 1e300 ? Number(value.toPrecision(12)) : value,
  );

describe("the database and the evaluator give the same rows, or fail for the same reason", () => {
  for (const [name, query] of Object.entries(queries)) {
    it.effect.prop(
      name,
      {
        rows: Arbitrary.array(Arbitrary.schema(Row), { maxLength: 5 }),
        vectors: Arbitrary.array(Arbitrary.schema(vectors), { maxLength: 3 }),
      },
      ({ rows, vectors }) => {
        const target = view("view", query, {
          sources: new Map<string, Query.Query<any>>([
            ["items", q().select((r) => r)],
            ["points", Query.from(points).select((r) => r)],
          ]),
        });

        const sorted = (found: readonly unknown[]) =>
          found.map((row) => encode(rounded(row as object))).toSorted();

        return Effect.gen(function* () {
          const { createRows, defineTable, listRows, transaction } = yield* Stored;
          yield* defineTable(items);
          yield* defineTable(points);

          // The evaluator reads the rows as the database returns them.
          yield* transaction(
            Effect.andThen(
              createRows(
                items,
                rows.map((row, id) => ({ ...row, id })),
              ),
              createRows(
                points,
                vectors.map((row, id) => ({ ...row, id })),
              ),
            ),
          );

          const sources = new Map<string, readonly unknown[]>([
            ["items", yield* listRows(Query.from(items).select((r) => r))],
            ["points", yield* listRows(Query.from(points).select((r) => r))],
          ]);

          const reason = (cause: unknown) => (Predicate.isError(cause) ? cause.message : "unknown");

          const expected = yield* Effect.try({
            try: () => sorted(evaluate(query, sources, () => expect.fail("No calls here"))),
            catch: reason,
          }).pipe(Effect.catch(Effect.succeed));

          const actual = yield* listRows(target).pipe(
            Effect.map(sorted),
            Effect.catchTag("ViewError", ({ cause }) => Effect.succeed(reason(cause))),
          );

          expect(actual).toEqual(expected);
        }).pipe(Effect.provide(Layer.fresh(Storage)));
      },
    );
  }
});
