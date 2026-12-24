import { expect, it } from "@effect/vitest";
import * as Fn from "@tractorbeam/pipelines/Fn";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Database, Transaction } from "../src/internal/database/database.ts";
import * as LogicalCall from "../src/internal/execution/call.ts";
import * as Work from "../src/internal/execution/work.ts";
import * as Pipeline from "../src/internal/registration/pipeline.ts";
import * as PipelinePlan from "../src/internal/registration/plan.ts";
import { Storage } from "./sqlite.ts";

const Job = Fn.make("Job", {
  input: Schema.Int,
  output: Schema.Int,
  run: (n) => Effect.succeed(n),
});

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

it.effect("the database allows only the attempt number that a call would start with", () =>
  Effect.gen(function* () {
    const pipeline = Pipeline.plan("Numbers", {
      inboxes: [],
      functions: [Job],
      views: [],
      outboxes: [],
    });

    const plan = yield* Effect.fromResult(PipelinePlan.make(pipeline));
    const work = Work.make(plan, 0);
    const { logicalCalls, dependencies } = plan;

    const statuses: readonly LogicalCall.LogicalCall["status"][] = [
      { _tag: "Queued" },
      { _tag: "Retrying", error: "no" },
      { _tag: "Suspended" },
      { _tag: "Running" },
      { _tag: "Stopped", reason: "no" },
      { _tag: "Indeterminate" },
      { _tag: "Failed", error: "no" },
      { _tag: "Succeeded", value: 1 },
    ];

    const stored = statuses.map((status, n) => ({
      functionId: Job.id,
      logicalCallId: uuid(n),
      input: n,
      memoKey: uuid(n),
      since: undefined,
      trace: undefined,
      readyAt: 0,
      sequence: n,
      attempt: 1,
      status,
    }));

    const db = yield* Database;

    for (const table of plan.tables) {
      yield* db.defineTable(table);
    }

    for (const view of work.definitions) {
      yield* db.defineView(view, plan.tables);
    }

    yield* db.transaction(
      Effect.gen(function* () {
        const tx = yield* Transaction;

        for (const [n, call] of stored.entries()) {
          yield* tx.put(logicalCalls, call);

          // An answered request lets a suspended call resume.
          yield* tx.put(dependencies, {
            parentLogicalCallId: call.logicalCallId,
            sequence: 0,
            physicalCallId: uuid(100 + n),
            childLogicalCallId: uuid(statuses.length - 1),
            request: { functionId: Job.id, input: 0 },
          });
        }
      }),
    );

    const awaited = Work.ids(
      "awaited",
      stored.map(({ logicalCallId }) => logicalCallId),
    );

    const expected = [[], [uuid(2)], [uuid(0), uuid(1)], []];
    const queue = yield* db.rows(Work.queue([work], awaited, 0));

    expect(queue.map(({ logicalCallId, attempt }) => [logicalCallId, attempt]).sort()).toEqual([
      [uuid(0), 2],
      [uuid(1), 2],
      [uuid(2), 1],
    ]);

    for (const [attempt, ids] of expected.entries()) {
      const attempts = stored.map((call) => ({ ...call, attempt }));
      const rows = yield* db.rows(Work.still(work, awaited, attempts));
      expect(rows.map(({ id }) => id).toSorted()).toEqual(ids);
    }
  }).pipe(Effect.provide(Storage)),
);
