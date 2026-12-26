import { expect, it } from "@effect/vitest";
import * as Fn from "@tractorbeam/pipelines/Fn";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";

import * as PhysicalCall from "../src/internal/execution/attempt.ts";
import type * as LogicalCall from "../src/internal/execution/call.ts";
import { from } from "../src/internal/query/query.ts";
import * as Pipeline from "../src/internal/registration/pipeline.ts";
import * as PipelinePlan from "../src/internal/registration/plan.ts";
import { relations } from "../src/internal/storage/history.ts";
import { Storage } from "../src/internal/storage/storage.ts";
import { Storage as Live } from "./sqlite.ts";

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
    const { listRows, openAssignments, openPipeline, transaction } = yield* Storage;
    yield* openAssignments(new Map());
    const history = yield* openPipeline(pipeline.name, plan.tables);

    const statuses: readonly LogicalCall.Decision["status"][] = [
      { _tag: "Queued" },
      { _tag: "Retrying", error: "no" },
      { _tag: "Suspended" },
      { _tag: "Running" },
      { _tag: "Stopped", reason: "no" },
      { _tag: "Indeterminate" },
      { _tag: "Failed", error: "no" },
      { _tag: "Succeeded", value: 1 },
    ];

    const ids = statuses.map((_, n) => uuid(n));

    yield* transaction(
      Effect.gen(function* () {
        yield* history.setFunctions([{ id: Job.id, outbox: false }]);

        for (const [n, status] of statuses.entries()) {
          const logicalCallId = uuid(n);
          const physicalCallId = uuid(100 + n);
          const call = { logicalCallId, attempt: 1, readyAt: 0 };

          yield* history.createCall({
            ...call,
            functionId: Job.id,
            memoKey: uuid(n),
            sequence: n,
            input: n,
            since: undefined,
            trace: undefined,
          });

          if (status._tag !== "Queued") {
            const running = PhysicalCall.running(Job.id, physicalCallId, 0, [
              { ...call, input: n, trace: undefined },
            ]);

            yield* history.createPhysicalCall(running);

            if (status._tag !== "Running") {
              const result = Match.value(status).pipe(
                Match.tag("Succeeded", () => ({ _tag: "Success", success: 1 })),
                Match.tag("Suspended", () => null),
                Match.orElse(() => ({ _tag: "Failure", failure: "no" })),
              );

              yield* history.updatePhysicalCall({ ...running, status: "completed" }, [result]);
            }
          }

          if (["Retrying", "Stopped", "Indeterminate", "Failed"].includes(status._tag)) {
            yield* history.setDecision({ ...call, status }, status as Schema.Json);
          }

          // An answered request lets a suspended call resume.
          yield* history.createRequest({
            parentLogicalCallId: logicalCallId,
            sequence: 0,
            physicalCallId,
            childLogicalCallId: uuid(statuses.length - 1),
            request: { functionId: Job.id, input: 0 },
          });
        }
      }),
    );

    const { logicalCalls } = relations(pipeline.name);
    const derived = yield* listRows(from(logicalCalls).select((call) => call));

    expect(derived.map(({ logicalCallId, status }) => [logicalCallId, status])).toEqual(
      ids.map((id, n) => [id, statuses[n]]),
    );

    const ready = yield* history.listReadyAttempts([], 0);

    expect(ready.map(({ logicalCallId, attempt }) => [logicalCallId, attempt])).toEqual([
      [uuid(0), 1],
      [uuid(1), 2],
      [uuid(2), 1],
    ]);

    // Nothing uses the queued call, so it can only start while a query waits for it.
    const idle = yield* history.listIdleCalls([]);
    const needed = yield* history.listReadyAttempts(idle, 0);
    expect(idle).toEqual([uuid(0)]);
    expect(needed.map(({ logicalCallId }) => logicalCallId)).toEqual([uuid(1), uuid(2)]);
  }).pipe(Effect.provide(Live)),
);
