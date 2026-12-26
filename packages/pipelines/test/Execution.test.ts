import { expect, it } from "@effect/vitest";
import * as Fn from "@tractorbeam/pipelines/Fn";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as PhysicalCall from "../src/internal/execution/physicalCall.ts";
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

    // How each attempt ends, and the status that gives its logical call.
    const cases = [
      { status: { _tag: "Queued" } },
      { ended: { status: "Failed", result: "no", retryAt: 0 }, status: { _tag: "Retrying" } },
      { ended: { status: "Suspended" }, status: { _tag: "Suspended" } },
      { ended: undefined, status: { _tag: "Running" } },
      { ended: { status: "Indeterminate" }, status: { _tag: "Stopped", reason: "no" } },
      { ended: { status: "Indeterminate" }, status: { _tag: "Indeterminate" } },
      { ended: { status: "Failed", result: "no" }, status: { _tag: "Failed", error: "no" } },
      { ended: { status: "Succeeded", result: 1 }, status: { _tag: "Succeeded", value: 1 } },
    ] as const;

    const ids = cases.map((_, n) => uuid(n));

    yield* transaction(
      Effect.gen(function* () {
        yield* history.setFunctions([{ id: Job.id, outbox: false }]);

        for (const [n, { status, ...started }] of cases.entries()) {
          const logicalCallId = uuid(n);
          const physicalCallId = uuid(100 + n);

          yield* history.createLogicalCall({
            logicalCallId,
            functionId: Job.id,
            memoKey: uuid(n),
            input: n,
            since: undefined,
            readyAt: 0,
            trace: undefined,
          });

          if ("ended" in started) {
            yield* history.createPhysicalCall(
              PhysicalCall.running(Job.id, physicalCallId, 0, [
                { logicalCallId, input: n, attempt: 1, readyAt: 0, trace: undefined },
              ]),
            );

            if (started.ended) {
              yield* history.updatePhysicalCall(physicalCallId, 0, [started.ended]);
            }
          }

          if (status._tag === "Stopped") {
            yield* history.setStopReason([logicalCallId], status.reason);
          }

          // An answered request lets a suspended logical call resume.
          yield* history.createRequest({
            parentLogicalCallId: logicalCallId,
            physicalCallId,
            childLogicalCallId: uuid(cases.length - 1),
            request: { functionId: Job.id, input: 0 },
          });
        }
      }),
    );

    const { logicalCalls } = relations(pipeline.name);
    const derived = yield* listRows(from(logicalCalls).select((row) => row));

    expect(derived.map(({ logicalCallId, status }) => [logicalCallId, status])).toEqual(
      ids.map((id, n) => [id, cases[n]!.status]),
    );

    const ready = yield* history.listReadyAttempts([], 0);

    expect(ready.map(({ logicalCallId, attempt }) => [logicalCallId, attempt])).toEqual([
      [uuid(0), 1],
      [uuid(1), 2],
      [uuid(2), 1],
    ]);

    // Nothing uses the queued logical call, so it can only start while a query waits for it.
    const idle = yield* history.listIdleLogicalCalls([]);
    const needed = yield* history.listReadyAttempts(idle, 0);
    expect(idle).toEqual([uuid(0)]);
    expect(needed.map(({ logicalCallId }) => logicalCallId)).toEqual([uuid(1), uuid(2)]);
  }).pipe(Effect.provide(Live)),
);
