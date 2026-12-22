import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, expect, it } from "@effect/vitest";
import { eq, Query } from "@tractorbeam/sdk";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as SqlStorage from "../src/internal/sqlStorage.ts";
import { layerMemory, Storage, table, Transaction } from "../src/internal/storage.ts";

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
        db.define(jobs);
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
});
