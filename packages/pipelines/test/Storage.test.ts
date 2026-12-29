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

import * as Internal from "../src/internal/query/query.ts";
import { layer, Storage } from "../src/internal/storage/storage.ts";
import { Sql, Storage as Live, table } from "./sqlite.ts";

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
  note: Text.pipe(Schema.NullOr),
  big: Schema.BigInt,
  bytes: Schema.Uint8Array,
  active: Schema.Boolean,
  scores: Size.pipe(Schema.NullOr, Schema.Array),
  event: Schema.Struct({
    "a.b": Text.pipe(Schema.NullOr, Schema.optionalKey),
    tags: Schema.Array(Text),
  }),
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

const odd = table('Odd/"rows".v1', Odd);

const State = Schema.Literals(["queued", "running", "done"]);
const Job = Schema.Struct({ id: Schema.String, state: State, n: Schema.Int });
type Job = typeof Job.Type;

const jobs = table("jobs", Job);
const all = Query.from(jobs).select((job) => job);

const Step = Schema.Struct({
  jobs: Schema.Array(Schema.Struct({ state: State, n: Schema.Int })),
  abort: Schema.Boolean,
});

const sorted = (rows: readonly { readonly id: string }[]) =>
  rows.toSorted((a, b) => a.id.localeCompare(b.id));

describe("storage", () => {
  it.effect("queries resolve bound sources through nested reads and joins", () =>
    Effect.gen(function* () {
      const { listRows } = yield* Storage;
      const At = Schema.Struct({ at: Schema.Finite });
      const bound = { id: "bound", schema: At, values: [{ at: 7 }] };
      const value = Internal.from(bound).select(({ at }) => ({ at }));
      const nested = { kind: "view" as const, id: "nested", schema: At, source: value };

      const matching = Internal.from(nested)
        .whereExists(bound, (row, bound) => eq(row.at, bound.at))
        .select((row) => row);

      const direct = yield* listRows(value);
      const joined = yield* listRows(matching);
      const named = yield* listRows(Internal.view("matching", matching));
      expect(direct).toEqual([{ at: 7 }]);
      expect(joined).toEqual(direct);
      expect(named).toEqual(direct);
    }).pipe(Effect.provide(Live)),
  );

  it.effect.prop(
    "queries match a list of rows through committed and aborted transactions",
    { steps: Arbitrary.array(Arbitrary.schema(Step), { maxLength: 8 }) },
    ({ steps }) =>
      Effect.gen(function* () {
        const { createRows, defineTable, listRows, transaction } = yield* Storage;
        yield* defineTable(jobs);
        let committed: readonly Job[] = [];

        const matches = Effect.fnUntraced(function* (expected: readonly Job[]) {
          const rows = yield* listRows(all);

          const queued = yield* listRows(
            Query.from(jobs)
              .where((job) => eq(job.state, "queued"))
              .select((job) => job),
          );

          expect(sorted(rows)).toEqual(sorted(expected));
          expect(sorted(queued)).toEqual(sorted(expected.filter((job) => job.state === "queued")));
        });

        for (const [step, { jobs: added, abort }] of steps.entries()) {
          const rows = added.map((job, index) => ({ ...job, id: `${step}/${index}` }));
          const staged = [...committed, ...rows];

          yield* transaction(
            Effect.gen(function* () {
              yield* createRows(jobs, rows);
              yield* matches(staged);

              if (abort) {
                return yield* Effect.fail("abort" as const);
              }
            }),
          ).pipe(
            Effect.catchIf(
              (error) => error === "abort",
              () => Effect.void,
            ),
          );

          committed = abort ? committed : staged;
          yield* matches(committed);
        }
      }).pipe(Effect.provide(Layer.fresh(Live))),
  );

  it.effect("an overflow fails the view that computes it, but not the write or other views", () =>
    Effect.gen(function* () {
      const { createRows, defineTable, defineView, listRows, transaction } = yield* Storage;
      const charges = table("charges", Schema.Struct({ id: Schema.String, n: Schema.Finite }));

      const amounts = Internal.view(
        "amounts",
        Query.from(charges).select(({ n }) => ({ n })),
      );

      const total = Internal.view(
        "total",
        Internal.from(amounts).aggregate(({ n }) => ({ sum: Query.sum(n) })),
      );

      yield* defineTable(charges);
      yield* defineView(amounts);
      yield* defineView(total);

      const add = (id: string, n: number) => transaction(createRows(charges, [{ id, n }]));
      yield* add("a", Number.MAX_VALUE);
      const before = yield* listRows(total);
      expect(before).toEqual([{ sum: Number.MAX_VALUE }]);
      yield* add("b", Number.MAX_VALUE);
      const overflow = yield* Effect.flip(listRows(total));
      expect(overflow._tag).toBe("ViewError");
      const rows = yield* listRows(amounts);
      expect(rows).toEqual([{ n: Number.MAX_VALUE }, { n: Number.MAX_VALUE }]);
    }).pipe(Effect.provide(Layer.fresh(Live))),
  );

  it.effect("concurrent transactions don't lose each other's writes", () =>
    Effect.gen(function* () {
      const { createRows, defineTable, listRows, transaction } = yield* Storage;
      yield* defineTable(jobs);

      const append = transaction(
        Effect.gen(function* () {
          const { length } = yield* listRows(all);
          yield* Effect.yieldNow;
          yield* createRows(jobs, [{ id: String(length), state: "done", n: length }]);
        }),
      );

      yield* Effect.all(Effect.replicate(append, 5), { concurrency: 5 });
      const rows = yield* listRows(all);
      expect(sorted(rows).map(({ id }) => id)).toEqual(["0", "1", "2", "3", "4"]);
    }).pipe(Effect.provide(Layer.fresh(Live))),
  );

  it.effect(
    "a subscriber sees the current rows, then each commit without waiting for the clock",
    () =>
      Effect.gen(function* () {
        const { createRows, defineTable, defineView, transaction, watchRows } = yield* Storage;

        const latest = Internal.view(
          "latest",
          Query.from(jobs).aggregate(({ n }) => ({ n: Query.max(n) })),
        );

        yield* defineTable(jobs);
        yield* defineView(latest);

        const add = (n: number) =>
          transaction(createRows(jobs, [{ id: String(n), state: "done", n }]));

        yield* add(1);
        const updates = yield* Queue.unbounded<unknown>();

        yield* watchRows(latest).pipe(
          Stream.runForEach((changes) => Queue.offer(updates, changes)),
          Effect.forkScoped,
        );

        const first = yield* Queue.take(updates);
        expect(first).toEqual([{ _tag: "Insert", row: { n: 1 } }]);

        for (const n of [2, 3]) {
          yield* add(n);
          const changes = yield* Queue.take(updates);

          expect(changes).toEqual([
            { _tag: "Remove", row: { n: n - 1 } },
            { _tag: "Insert", row: { n } },
          ]);
        }
      }).pipe(Effect.provide(Layer.fresh(Live))),
  );

  it.effect.prop(
    "a row reads back as it was written, whatever its fields hold",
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

        const { createRows, defineTable, listRows, transaction } = yield* Storage;
        yield* defineTable(odd);
        yield* transaction(createRows(odd, [row]));
        const rows = yield* listRows(Query.from(odd).select((r) => r));
        expect(rows).toEqual([row]);
      }).pipe(Effect.provide(Layer.fresh(Live))),
  );
});

it.effect("a defined view follows writes, rollbacks and redefinition", () =>
  Effect.gen(function* () {
    const define = (state: Job["state"]) =>
      Internal.view(
        "defined",
        Query.from(jobs)
          .where((job) => eq(job.state, state))
          .select(({ id }) => ({ id })),
      );

    const readerOf = (defined: ReturnType<typeof define>) =>
      Internal.from(defined).select((row) => row);

    const open = Effect.fnUntraced(function* (defined: ReturnType<typeof define>) {
      const storage = yield* Storage;
      yield* storage.defineTable(jobs);
      yield* storage.defineView(defined);
      return storage;
    }, Effect.provide(layer));

    const queued = define("queued");
    const { createRows, listRows, transaction } = yield* open(queued);

    const write = Effect.gen(function* () {
      yield* createRows(jobs, [{ id: "a", state: "queued", n: 0 }]);
      const first = yield* listRows(readerOf(queued));

      yield* createRows(jobs, [
        { id: "b", state: "queued", n: 0 },
        { id: "c", state: "done", n: 0 },
      ]);

      const second = yield* listRows(readerOf(queued));
      return [sorted(first), sorted(second)];
    });

    const staged = [[{ id: "a" }], [{ id: "a" }, { id: "b" }]];
    const aborted = yield* Effect.flip(transaction(Effect.flatMap(write, Effect.fail)));
    const afterAbort = yield* listRows(readerOf(queued));
    const committed = yield* transaction(write);
    const afterCommit = yield* listRows(readerOf(queued));
    expect(aborted).toEqual(staged);
    expect(afterAbort).toEqual([]);
    expect(committed).toEqual(staged);
    expect(sorted(afterCommit)).toEqual(staged[1]);

    // Reopening with another query must not reuse the old definition.
    const done = define("done");
    const reopened = yield* open(done);
    const redefined = yield* reopened.listRows(readerOf(done));
    expect(redefined).toEqual([{ id: "c" }]);
  }).pipe(Effect.provide(Sql)),
);

it.effect("storage exposes typed columns and rejects incompatible layouts and names", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { createRows, defineTable, transaction } = yield* Storage;
    yield* defineTable(jobs);
    yield* transaction(createRows(jobs, [{ id: "a", state: "done", n: 2 }]));
    const rows = yield* sql`SELECT state, typeof(n) AS storage FROM jobs WHERE n > 1`;
    expect(rows).toEqual([{ state: "done", storage: "real" }]);
    const changed = table("jobs", Schema.Struct({ ...Job.fields, n: Schema.String }));
    const mismatch = yield* Effect.flip(defineTable(changed));
    expect(String(mismatch.cause)).toMatch(/Incompatible/);
    const error = yield* Effect.flip(defineTable(table("Jobs", Job)));
    expect(String(error.cause)).toMatch(/only by case/);
  }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(Sql)))),
);

it.effect("columns keep any name, and optional and nullable values stay distinct", () =>
  Effect.gen(function* () {
    const { createRows, defineTable, listRows, transaction } = yield* Storage;

    const records = table(
      "records",
      Schema.Struct({
        key: Schema.String,
        row: Schema.Boolean,
        "a.b": Schema.NullOr(Schema.Int),
        ROW: Schema.Struct({ note: Schema.String.pipe(Schema.NullOr, Schema.optionalKey) }),
        item: Schema.Union([Schema.String, Schema.Int]),
      }),
      ["key", "row"],
    );

    yield* defineTable(records);
    const first = { key: "one", row: true, "a.b": null, ROW: {}, item: "42" };
    const second = { key: "two", row: false, "a.b": 3, ROW: { note: null }, item: 42 };
    yield* transaction(createRows(records, [first, second]));
    const rows = yield* listRows(Query.from(records).select((r) => r));
    expect(rows).toStrictEqual([first, second]);
  }).pipe(Effect.provide(Live)),
);

it.effect("reopening reuses installed views without replacing unrelated tables or views", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE VIEW tb_view_0 AS SELECT 42 AS n`;
    yield* sql`CREATE TABLE tb_view_1 (n INTEGER)`;
    const jobsView = Internal.view("jobsView", all);

    const open = Effect.gen(function* () {
      const storage = yield* Storage;
      yield* storage.defineTable(jobs);
      yield* storage.defineView(jobsView);
      return storage;
    }).pipe(Effect.provide(layer));

    const { createRows, transaction } = yield* open;
    const before = yield* sql`SELECT name FROM sqlite_master ORDER BY name`;
    const job = { id: "a", state: "done", n: 2 } as const;
    yield* transaction(createRows(jobs, [job]));
    const reopened = yield* open;
    const rows = yield* reopened.listRows(jobsView);
    const original = yield* sql`SELECT n FROM tb_view_0`;
    const after = yield* sql`SELECT name FROM sqlite_master ORDER BY name`;
    expect(rows).toEqual([job]);
    expect(original).toEqual([{ n: 42 }]);
    expect(after).toEqual(before);
  }).pipe(Effect.provide(Sql)),
);
