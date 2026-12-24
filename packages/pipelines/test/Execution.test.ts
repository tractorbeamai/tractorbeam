import { expect, it } from "@effect/vitest";
import * as Fn from "@tractorbeam/pipelines/Fn";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Database, Transaction } from "../src/internal/database/database.ts";
import * as PhysicalCall from "../src/internal/execution/attempt.ts";
import * as LogicalCall from "../src/internal/execution/call.ts";
import { Suspended } from "../src/internal/execution/replay.ts";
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
    const { calls, physicalCalls, decisions, dependencies, logicalCalls } = plan;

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

    const stored = statuses.map((_, n) => ({
      functionId: Job.id,
      logicalCallId: uuid(n),
      input: n,
      memoKey: uuid(n),
      since: undefined,
      trace: undefined,
      readyAt: 0,
      sequence: n,
    }));

    const db = yield* Database;

    for (const table of plan.tables) {
      yield* db.defineTable(table);
    }

    yield* db.defineView(logicalCalls.source, plan.tables);

    for (const view of work.definitions) {
      yield* db.defineView(view, plan.tables);
    }

    yield* db.transaction(
      Effect.gen(function* () {
        const tx = yield* Transaction;

        for (const [n, call] of stored.entries()) {
          const { logicalCallId, readyAt } = call;
          const status = statuses[n]!;
          yield* tx.put(calls, call);

          if (status._tag !== "Queued") {
            const running = PhysicalCall.running(Job.id, uuid(200 + n), 0, [
              { logicalCallId, input: n, attempt: 1, readyAt, trace: undefined },
            ]);

            const reply = Match.value(status).pipe(
              Match.tag("Succeeded", () => Result.succeed(1)),
              Match.tag("Suspended", () =>
                Suspended.make({ calls: [{ functionId: Job.id, input: 0 }] }),
              ),
              Match.orElse(() => Result.fail("no")),
            );

            yield* tx.put(
              physicalCalls,
              status._tag === "Running"
                ? running
                : PhysicalCall.finish(
                    running,
                    PhysicalCall.Outcome.Replied({ replies: [reply] }),
                    0,
                  ),
            );
          }

          if (["Retrying", "Stopped", "Indeterminate", "Failed"].includes(status._tag)) {
            yield* tx.put(decisions, { logicalCallId, attempt: 1, readyAt, status });
          }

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

    const derived = yield* db.rows(logicalCalls.source, "sequence");
    expect(derived.map(({ status }) => status)).toEqual(statuses);

    const awaited = Work.ids(
      "awaited",
      stored.map(({ logicalCallId }) => logicalCallId),
    );

    const expected = [[], [uuid(0), uuid(2)], [uuid(1)], []];
    const queue = yield* db.rows(Work.queue([work], awaited, 0));

    expect(queue.map(({ logicalCallId, attempt }) => [logicalCallId, attempt]).sort()).toEqual([
      [uuid(0), 1],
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
