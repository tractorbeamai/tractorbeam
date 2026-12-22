import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, expect, it } from "@effect/vitest";
import { eq, Fn, Query } from "@tractorbeam/sdk";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlStorage from "../src/internal/sqlStorage.ts";
import { layerMemory, Storage, table, Transaction, type View } from "../src/internal/storage.ts";

// Values a column could change: null beside absent, a string that isn't valid
// Unicode, numbers SQLite reads differently as integers, and names that differ by case.
const Text = Schema.Union([
  Schema.String,
  Schema.Literals(["", "null", "1", "a\0b", "\ud800", '"', "😀"]),
]);

// JSON has no negative zero, so leave it out.
const Size = Schema.Literals([0, 5e-324, 2 ** 60, 1.7976931348623157e308, 1.5]);

const shape = <S extends Schema.Schema<string>, N extends Schema.Schema<number>>(
  text: S,
  size: N,
) =>
  Schema.Struct({
    id: text,
    at: Schema.UndefinedOr(size),
    size,
    note: text.pipe(Schema.NullOr, Schema.optionalKey),
    kind: Schema.Literals(["a", "b"]),
    flag: Schema.Boolean,
    big: Schema.BigInt,
    answer: Schema.Union([text, size]),
    event: Schema.Struct({
      user_id: Schema.NullOr(text),
      "a.b": Schema.optionalKey(text),
      tags: Schema.Array(text),
    }),
    cased: Schema.Struct({ id: text, ID: text }),
    maybe: Schema.optionalKey(Schema.Struct({ n: size })),
  });

// Rows are drawn from the odd values but stored under plain types, which get their own columns.
const odd = table('Odd/"rows"', shape(Schema.String, Schema.Finite), { key: (row) => row.id });

const State = Schema.Literals(["queued", "running", "done"]);

const Job = Schema.Struct({
  id: Schema.Literals(["a", "b", "c", "d"]),
  state: State,
  n: Schema.Int,
});

type Job = typeof Job.Type;

const Weighed = Schema.Struct({ id: Job.fields.id, scaled: Schema.Finite });
const jobs = table("jobs", Job, { key: (job) => job.id });
const all = Query.from(jobs).select((job) => job);

// Recorded answers for `Weigh`, keyed by the call's input.
const weights = table("weights", Schema.Struct({ n: Schema.Int, weight: Schema.Finite }), {
  key: ({ n }) => String(n),
});

const Weigh = Fn.make("Weigh", { input: Schema.Int, output: Schema.Finite });

const answers = new Map([
  [
    "Weigh",
    {
      table: weights,
      key: String,
      answer: ({ n, weight }: typeof weights.schema.Type) => ({ key: String(n), value: weight }),
    },
  ],
]);

const view = <F extends Query.Fields>(
  id: string,
  query: Query.Query<F>,
  sources: View<unknown>["sources"],
): View<Schema.Struct.Type<F>> => ({ id, schema: query.schema, query, sources, answers });

// A job shows up once its weight is recorded.
const weighed = view(
  "weighed",
  Query.from(jobs).select((job) => ({ id: job.id, scaled: Query.mul(Weigh.call(job.n), 10) })),
  new Map([["jobs", { table: jobs, row: (job: Job) => job }]]),
);

const total = view(
  "total",
  Query.from({ kind: "view", id: "Weighed", schema: weighed.schema as typeof Weighed }).aggregate(
    (r) => ({ jobs: Query.count(), scaled: Query.sum(r.scaled) }),
  ),
  new Map([["Weighed", weighed]]),
);

const Write = Schema.Union([
  Schema.TaggedStruct("Put", { job: Job }),
  Schema.TaggedStruct("Delete", { id: Job.fields.id }),
]);

const Step = Schema.Struct({ writes: Schema.Array(Write), abort: Schema.Boolean });
const byId = (a: Job, b: Job) => a.id.localeCompare(b.id);

describe.each([
  ["memory", layerMemory],
  [
    "sql",
    SqlStorage.layer.pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })), Layer.orDie),
  ],
] as const)("%s storage", (_, layer) => {
  it.effect.prop(
    "reads by key and by query match a map through committed and aborted transactions",
    { steps: Arbitrary.array(Arbitrary.schema(Step), { maxLength: 8 }) },
    ({ steps }) =>
      Effect.gen(function* () {
        const db = yield* Storage;
        yield* db.define(jobs);
        let committed = new Map<string, Job>();

        const matches = Effect.fnUntraced(function* (
          read: Pick<Storage["Service"], "get" | "query">,
          model: ReadonlyMap<string, Job>,
        ) {
          const expected = [...model.values()].sort(byId);

          for (const id of Job.fields.id.literals) {
            const job = yield* read.get(jobs, id);
            expect(job).toEqual(model.get(id));
          }

          const rows = yield* read.query(all);
          expect(rows.toSorted(byId)).toEqual(expected);

          const queued = yield* read.query(
            Query.from(jobs)
              .where((job) => eq(job.state, "queued"))
              .select((job) => job),
          );

          expect(queued.toSorted(byId)).toEqual(expected.filter((job) => job.state === "queued"));
        });

        for (const { writes, abort } of steps) {
          const staged = new Map(committed);

          yield* db
            .transaction(
              Effect.gen(function* () {
                const tx = yield* Transaction;

                for (const write of writes) {
                  if (write._tag === "Put") {
                    staged.set(write.job.id, write.job);
                    const saved = yield* tx.put(jobs, write.job);
                    expect(saved).toEqual(write.job);
                  } else {
                    staged.delete(write.id);
                    yield* tx.delete(jobs, write.id);
                  }
                }

                yield* matches(tx, staged);

                if (abort) {
                  return yield* Effect.fail("abort" as const);
                }
              }),
            )
            .pipe(
              Effect.catchIf(
                (error) => error === "abort",
                () => Effect.void,
              ),
            );

          committed = abort ? committed : staged;
          yield* matches(db, committed);
        }
      }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  const Change = Schema.Union([
    Schema.TaggedStruct("Job", {
      job: Job.mapFields((f) => ({ ...f, n: Schema.Literals([0, 1]) })),
    }),
    // The last weight overflows when the view scales it.
    Schema.TaggedStruct("Weight", {
      n: Schema.Literals([0, 1]),
      weight: Schema.Literals([1, 2, Number.MAX_VALUE]),
    }),
  ]);

  const Batch = Schema.Struct({ changes: Schema.Array(Change), abort: Schema.Boolean });

  it.effect.prop(
    "views match a model through committed, aborted and failing transactions",
    { batches: Arbitrary.array(Arbitrary.schema(Batch), { maxLength: 8 }) },
    ({ batches }) =>
      Effect.gen(function* () {
        const db = yield* Storage;
        yield* db.define(jobs, weights, weighed, total);
        type Model = { jobs: Map<string, Job>; weights: Map<number, number> };
        let committed: Model = { jobs: new Map(), weights: new Map() };
        let written = false;

        const expected = (model: Model) =>
          [...model.jobs.values()].sort(byId).flatMap(({ id, n }) => {
            const weight = model.weights.get(n);
            return weight === undefined ? [] : [{ id, scaled: weight * 10 }];
          });

        const totals = (rows: ReturnType<typeof expected>) => ({
          jobs: rows.length,
          scaled: rows.length ? rows.reduce((sum, row) => sum + row.scaled, 0) : null,
        });

        for (const { changes, abort } of batches) {
          const staged: Model = {
            jobs: new Map(committed.jobs),
            weights: new Map(committed.weights),
          };

          const outcome = yield* db
            .transaction(
              Effect.gen(function* () {
                const tx = yield* Transaction;

                for (const change of changes) {
                  if (change._tag === "Job") {
                    staged.jobs.set(change.job.id, change.job);
                    yield* tx.put(jobs, change.job);
                  } else {
                    staged.weights.set(change.n, change.weight);
                    yield* tx.put(weights, change);
                  }
                }

                const rows = expected(staged);

                if (changes.length && rows.every((row) => Number.isFinite(row.scaled))) {
                  const seen = yield* tx.rows(total);
                  expect(seen).toEqual([totals(rows)]);
                }

                if (abort) {
                  return yield* Effect.fail("abort" as const);
                }
              }),
            )
            .pipe(
              Effect.as("committed"),
              Effect.catch((error) =>
                Effect.succeed(error === "abort" ? "aborted" : String(error._tag)),
              ),
            );

          const overflows = expected(staged).some((row) => !Number.isFinite(row.scaled));
          const refused = overflows && changes.length ? "ViewError" : "committed";
          expect(outcome).toBe(abort ? "aborted" : refused);

          if (outcome === "committed") {
            committed = staged;
            written ||= changes.length > 0;
          }

          const rows = expected(committed);
          const each = yield* db.snapshot(weighed);
          const sum = yield* db.snapshot(total);
          expect(each.rows.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(rows);
          // Even a global aggregate has no row until something is written.
          expect(sum.rows).toEqual(written ? [totals(rows)] : []);
          const stored = yield* db.query(all);
          expect(stored.toSorted(byId)).toEqual([...committed.jobs.values()].sort(byId));
        }
      }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect.prop(
    "a row reads back as put returned it, whatever its fields hold",
    { row: Arbitrary.schema(shape(Text, Size)) },
    ({ row }) =>
      Effect.gen(function* () {
        const db = yield* Storage;
        yield* db.define(odd);
        const put = Effect.flatMap(Transaction, (tx) => tx.put(odd, row));
        const saved = yield* db.transaction(put);
        const found = yield* db.get(odd, row.id);
        const rows = yield* db.query(Query.from(odd).select((r) => r));
        // Generated structs may have no prototype, which only a strict comparison notices.
        expect(saved).toEqual(row);
        expect(found).toStrictEqual(saved);
        expect(rows).toStrictEqual([saved]);
      }).pipe(Effect.provide(Layer.fresh(layer))),
  );
});

it.effect("SQL storage gives fields columns and refuses a table stored with others", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const db = yield* Storage;
    yield* db.define(jobs);
    const put = Effect.flatMap(Transaction, (tx) => tx.put(jobs, { id: "a", state: "done", n: 2 }));
    yield* db.transaction(put);
    const rows = yield* sql`SELECT id, state, n FROM jobs WHERE n > 1`;
    expect(rows).toMatchObject([{ id: "a", state: "done", n: 2 }]);

    const changed = table("jobs", Schema.Struct({ id: Schema.String }), { key: (job) => job.id });
    const cased = table("Jobs", Job, { key: (job) => job.id });

    for (const other of [changed, cased]) {
      const error = yield* Effect.flip(db.define(other));
      expect(String(error.cause)).toMatch(/stored with other columns/);
    }
  }).pipe(
    Effect.provide(
      SqlStorage.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" }))),
    ),
  ),
);
