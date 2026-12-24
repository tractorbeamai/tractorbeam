import { describe, expect, it } from "@effect/vitest";
import { eq, Query } from "@tractorbeam/pipelines";
import * as Arbitrary from "effect/Arbitrary";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { Database, table, Transaction } from "../src/internal/database/database.ts";
import * as SqlDatabase from "../src/internal/database/sqlite/database.ts";
import { type View } from "../src/internal/query/query.ts";
import * as Internal from "../src/internal/query/query.ts";
import { Sql, Storage } from "./sqlite.ts";

// Values JSON or SQLite text could change. JSON has no negative zero, so leave it out.
const Text = Schema.Union([Schema.String, Schema.Literals(["", "a\0b", "\ud800", '"', "😀"])]);
const Size = Schema.Literals([0, 5e-324, 2 ** 60, Number.MAX_VALUE, 1.5]);

class Money extends Schema.Class<Money, { readonly brand: unique symbol }>("Money")({
  cents: Schema.Int,
}) {}
class Busy extends Schema.TaggedError<Busy>()("Busy", { reason: Schema.String }) {}

const Fields = Schema.Struct({
  id: Text,
  at: Schema.UndefinedOr(Size),
  note: Text.pipe(Schema.NullOr, Schema.optionalKey),
  big: Schema.BigInt,
  bytes: Schema.Uint8Array,
  active: Schema.Boolean,
  scores: Size.pipe(Schema.NullOr, Schema.Array),
  event: Schema.Struct({ "a.b": Schema.optionalKey(Text), tags: Schema.Array(Text) }),
});

const Odd = Schema.Struct({
  ...Fields.fields,
  option: Schema.Option(Size),
  result: Schema.Result(Size, Text),
  utc: Schema.DateTimeUtc,
  date: Schema.Date,
  price: Money,
  error: Busy,
});

const odd = table('Odd/"rows".v1', Odd, { key: (row) => row.id });

const State = Schema.Literals(["queued", "running", "done"]);

const Job = Schema.Struct({
  id: Schema.Literals(["a", "b", "c", "d"]),
  state: State,
  n: Schema.Int,
});

type Job = typeof Job.Type;

const jobs = table("jobs", Job, { key: (job) => job.id });
const all = Query.from(jobs).select((job) => job);

const Write = Schema.Union([
  Schema.TaggedStruct("Put", { job: Job }),
  Schema.TaggedStruct("Delete", { id: Job.fields.id }),
]);

const Step = Schema.Struct({ writes: Schema.Array(Write), abort: Schema.Boolean });
const byId = (a: Job, b: Job) => a.id.localeCompare(b.id);

describe("storage", () => {
  it.effect("queries resolve bound sources through nested reads and joins", () =>
    Effect.gen(function* () {
      const db = yield* Database;
      const value = Internal.from(Internal.bound(7)).select(({ at }) => ({ at }));
      const nested = Internal.relation("nested", value.schema, value);

      const matching = Internal.from(nested)
        .semiJoin(Internal.bound(7), (row, bound) => eq(row.at, bound.at))
        .select((row) => row);

      const direct = yield* db.rows(value);
      const joined = yield* db.rows(matching);
      const named = yield* db.rows(Internal.view("matching", matching));
      expect(direct).toEqual([{ at: 7 }]);
      expect(joined).toEqual(direct);
      expect(named).toEqual(direct);
    }).pipe(Effect.provide(Storage)),
  );

  it.effect.prop(
    "reads by key and by query match a map through committed and aborted transactions",
    { steps: Arbitrary.array(Arbitrary.schema(Step), { maxLength: 8 }) },
    ({ steps }) =>
      Effect.gen(function* () {
        const db = yield* Database;
        yield* db.defineTable(jobs);
        let committed = new Map<string, Job>();

        const matches = Effect.fnUntraced(function* (
          read: Pick<Database["Service"], "get" | "rows">,
          model: ReadonlyMap<string, Job>,
        ) {
          const expected = [...model.values()].sort(byId);

          for (const id of Job.fields.id.literals) {
            const job = yield* read.get(jobs, id);
            expect(job).toEqual(model.get(id));
          }

          const rows = yield* read.rows(all);
          expect(rows.toSorted(byId)).toEqual(expected);

          const queued = yield* read.rows(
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
      }).pipe(Effect.provide(Layer.fresh(Storage))),
  );

  it.effect.prop(
    "removing one copy changes the total once, and overflow rolls back both views",
    { n: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })) },
    ({ n }) =>
      Effect.gen(function* () {
        const db = yield* Database;

        const charges = table("charges", Schema.Struct({ id: Schema.String, n: Schema.Finite }), {
          key: (row) => row.id,
        });

        const amounts = Internal.view(
          "amounts",
          Query.from(charges).select(({ n }) => ({ n })),
          { keeps: "every" },
        );

        const total = Internal.view(
          "total",
          Internal.from(amounts).aggregate(({ n }) => ({ sum: Query.sum(n) })),
          { keeps: "every" },
        );

        yield* db.defineTable(charges);
        yield* db.defineView(amounts, [charges]);
        yield* db.defineView(total, [charges]);

        const pair = (n: number) =>
          db.transaction(
            Effect.gen(function* () {
              const tx = yield* Transaction;
              yield* tx.put(charges, { id: "a", n });
              yield* tx.put(charges, { id: "b", n });
            }),
          );

        yield* pair(n);
        const before = yield* db.snapshot(total);
        expect(before.rows).toEqual([{ sum: 2 * n }]);

        const overflow = yield* Effect.flip(pair(Number.MAX_VALUE));

        expect(overflow._tag).toBe("ViewError");
        const unchanged = yield* db.snapshot(total);
        expect(unchanged).toEqual(before);

        const removed = yield* db.transaction(
          Effect.gen(function* () {
            const tx = yield* Transaction;
            yield* tx.delete(charges, "a");
            return yield* tx.changes(amounts);
          }),
        );

        expect(removed).toEqual([{ _tag: "Remove", row: { n } }]);
        const after = yield* db.snapshot(total);
        expect(after.rows).toEqual([{ sum: n }]);
      }).pipe(Effect.provide(Layer.fresh(Storage))),
  );

  it.effect("concurrent transactions don't lose each other's writes", () =>
    Effect.gen(function* () {
      const db = yield* Database;
      yield* db.defineTable(jobs);

      const increment = db.transaction(
        Effect.gen(function* () {
          const tx = yield* Transaction;
          const job = yield* tx.get(jobs, "a");
          yield* Effect.yieldNow;
          yield* tx.put(jobs, { id: "a", state: "done", n: (job?.n ?? 0) + 1 });
        }),
      );

      yield* Effect.all(Effect.replicate(increment, 5), { concurrency: 5 });
      const job = yield* db.get(jobs, "a");
      expect(job?.n).toBe(5);
    }).pipe(Effect.provide(Layer.fresh(Storage))),
  );

  it.effect("a subscriber sees each commit without waiting for the clock", () =>
    Effect.gen(function* () {
      const db = yield* Database;
      const jobsView = Internal.view("jobsView", all, { keeps: "every" });
      yield* db.defineTable(jobs);
      yield* db.defineView(jobsView, [jobs]);

      const put = (n: number) =>
        db.transaction(
          Effect.flatMap(Transaction, (tx) => tx.put(jobs, { id: "a", state: "done", n })),
        );

      yield* put(1);
      const { cursor } = yield* db.snapshot(jobsView);
      const frames = yield* Queue.unbounded<unknown>();

      yield* db.subscribe(jobsView, cursor).pipe(
        Stream.runForEach(({ changes }) => Queue.offer(frames, changes)),
        Effect.forkScoped,
      );

      for (const n of [2, 3]) {
        yield* put(n);
        const changes = yield* Queue.take(frames);

        expect(changes).toMatchObject([
          { _tag: "Remove", row: { n: n - 1 } },
          { _tag: "Insert", row: { n } },
        ]);
      }
    }).pipe(Effect.provide(Layer.fresh(Storage))),
  );

  it.effect.prop(
    "a row reads back as put returned it, whatever its fields hold",
    // Keep generated inputs serializable so fuzzing can save a failing case.
    {
      fields: Fields,
      n: Schema.Int.check(Schema.isBetween({ minimum: -100000, maximum: 100000 })),
    },
    ({ fields, n }) =>
      Effect.gen(function* () {
        const utc = DateTime.makeUnsafe(n);

        const row = {
          ...fields,
          option: Option.fromNullishOr(fields.at),
          result: fields.active ? Result.succeed(fields.at ?? 0) : Result.fail(fields.id),
          utc,
          date: DateTime.toDateUtc(utc),
          price: Money.make({ cents: n }),
          error: Busy.make({ reason: fields.id }),
        };

        const db = yield* Database;
        yield* db.defineTable(odd);
        const put = Effect.flatMap(Transaction, (tx) => tx.put(odd, row));
        const saved = yield* db.transaction(put);
        const found = yield* db.get(odd, row.id);
        const rows = yield* db.rows(Query.from(odd).select((r) => r));
        // Generated structs may have no prototype, which only a strict comparison notices.
        expect(saved).toEqual(row);
        expect(found).toStrictEqual(saved);
        expect(rows).toStrictEqual([saved]);
      }).pipe(Effect.provide(Layer.fresh(Storage))),
  );
});

it.effect("a view that keeps its latest rows follows writes, rollbacks and redefinition", () =>
  Effect.gen(function* () {
    const Id = Schema.Struct({ id: Schema.String });

    const keep = (state: Job["state"]) =>
      Internal.view(
        "kept",
        Query.from(jobs)
          .where((job) => eq(job.state, state))
          .select(({ id }) => ({ id })),
        { keeps: "latest" },
      );

    // A union reads kept and computed members together, with every duplicate.
    const twice = (kept: View<unknown>) => {
      const source = {
        schema: Id,
        union: [kept, kept, Query.from(jobs).select(({ id }) => ({ id }))],
      };

      const both = Internal.relation("both", Id, source);
      return Internal.view(
        "twice",
        Query.from(both).select((row) => row),
      );
    };

    const sorted = (rows: readonly { readonly id: string }[]) =>
      rows.map(({ id }) => id).toSorted();

    const open = Effect.fnUntraced(function* (kept: View<unknown>) {
      const db = yield* Database;
      yield* db.defineTable(jobs);
      yield* db.defineView(kept, [jobs]);
      return db;
    }, Effect.provide(SqlDatabase.layer));

    const queued = keep("queued");
    const db = yield* open(queued);

    const write = Effect.gen(function* () {
      const tx = yield* Transaction;
      yield* tx.put(jobs, { id: "a", state: "queued", n: 0 });
      const first = yield* tx.rows(twice(queued).query);
      yield* tx.put(jobs, { id: "b", state: "queued", n: 0 });
      yield* tx.put(jobs, { id: "a", state: "done", n: 0 });
      const second = yield* tx.rows(twice(queued));
      return [sorted(first), sorted(second)];
    });

    const staged = [
      ["a", "a", "a"],
      ["a", "b", "b", "b"],
    ];

    const aborted = yield* Effect.flip(db.transaction(Effect.flatMap(write, Effect.fail)));
    const afterAbort = yield* db.rows(twice(queued));
    const committed = yield* db.transaction(write);
    const afterCommit = yield* db.rows(twice(queued));
    expect(aborted).toEqual(staged);
    expect(afterAbort).toEqual([]);
    expect(committed).toEqual(staged);
    expect(sorted(afterCommit)).toEqual(staged[1]);

    // Reopening with another query must not serve the rows kept for the old one.
    const done = keep("done");
    const reopened = yield* open(done);
    const redefined = yield* reopened.rows(twice(done));
    expect(sorted(redefined)).toEqual(["a", "a", "a", "b"]);
  }).pipe(Effect.provide(Sql)),
);

it.effect("storage exposes typed columns and rejects incompatible layouts and names", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const db = yield* Database;
    yield* db.defineTable(jobs);
    const put = Effect.flatMap(Transaction, (tx) => tx.put(jobs, { id: "a", state: "done", n: 2 }));
    yield* db.transaction(put);
    const rows = yield* sql`SELECT state, typeof(n) AS storage FROM jobs WHERE n > 1`;
    expect(rows).toEqual([{ state: "done", storage: "real" }]);

    const changed = table("jobs", Schema.Struct({ ...Job.fields, n: Schema.String }), {
      key: (job) => job.id,
    });

    const mismatch = yield* Effect.flip(db.defineTable(changed));
    const saved = yield* db.get(jobs, "a");
    expect(String(mismatch.cause)).toMatch(/Incompatible/);
    expect(saved).toEqual({ id: "a", state: "done", n: 2 });
    const cased = table("Jobs", Job, { key: (job) => job.id });
    const error = yield* Effect.flip(db.defineTable(cased));
    expect(String(error.cause)).toMatch(/only by case/);
  }).pipe(Effect.provide(SqlDatabase.layer.pipe(Layer.provideMerge(Sql)))),
);

it.effect(
  "the internal key leaves user columns intact, including optional and nullable values",
  () =>
    Effect.gen(function* () {
      const db = yield* Database;

      const records = table(
        "records",
        Schema.Struct({
          __TB_KEY: Schema.String,
          key: Schema.String,
          row: Schema.Boolean,
          "a.b": Schema.NullOr(Schema.Int),
          note: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
          item: Schema.Union([Schema.String, Schema.Int]),
        }),
        { key: (record) => record.key },
      );

      yield* db.defineTable(records);
      const first = { __TB_KEY: "user", key: "one", row: true, "a.b": null, item: "42" };
      const second = { ...first, key: "two", row: false, "a.b": 3, note: null, item: 42 };

      yield* db.transaction(
        Effect.gen(function* () {
          const tx = yield* Transaction;
          yield* tx.put(records, first);
          yield* tx.put(records, second);
        }),
      );

      const rows = yield* db.rows(Query.from(records).select((r) => r));
      const one = yield* db.get(records, "one");
      const two = yield* db.get(records, "two");

      expect(rows.toSorted((a, b) => a.key.localeCompare(b.key))).toStrictEqual([first, second]);
      expect(one).toStrictEqual(first);
      expect(two).toStrictEqual(second);
    }).pipe(Effect.provide(Storage)),
);

it.effect("reopening reuses installed views without replacing unrelated tables or views", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE VIEW tb_view_0 AS SELECT 42 AS n`;
    yield* sql`CREATE TABLE tb_view_1 (n INTEGER)`;
    const jobsView = Internal.view("jobsView", all, { keeps: "every" });

    const open = Effect.gen(function* () {
      const db = yield* Database;
      yield* db.defineTable(jobs);
      yield* db.defineView(jobsView, [jobs]);
      return db;
    }).pipe(Effect.provide(SqlDatabase.layer));

    const db = yield* open;
    const before = yield* sql`SELECT name FROM sqlite_master ORDER BY name`;
    const job = { id: "a", state: "done", n: 2 } as const;
    yield* db.transaction(Effect.flatMap(Transaction, (tx) => tx.put(jobs, job)));
    const reopened = yield* open;
    const saved = yield* reopened.get(jobs, "a");
    const snapshot = yield* reopened.snapshot(jobsView);
    const original = yield* sql`SELECT n FROM tb_view_0`;
    const after = yield* sql`SELECT name FROM sqlite_master ORDER BY name`;
    expect(saved).toEqual(job);
    expect(snapshot.rows).toEqual([job]);
    expect(original).toEqual([{ n: 42 }]);
    expect(after).toEqual(before);
  }).pipe(Effect.provide(Sql)),
);

it.effect("opening a legacy database fails before any schema changes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE tb_versions (relation TEXT NOT NULL, revision INTEGER NOT NULL, row_data TEXT NOT NULL, PRIMARY KEY (relation, revision))`;
    yield* sql`CREATE VIEW tb_view_0 AS SELECT 42 AS n`;
    const before = yield* sql`SELECT * FROM sqlite_master`;
    const error = yield* Database.pipe(Effect.provide(SqlDatabase.layer), Effect.flip);
    const after = yield* sql`SELECT * FROM sqlite_master`;
    expect(String(error.cause)).toMatch(/tb_versions/);
    expect(after).toEqual(before);
  }).pipe(Effect.provide(Sql)),
);
