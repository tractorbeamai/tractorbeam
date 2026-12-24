import { expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Database, table, Transaction } from "../src/internal/database/database.ts";
import { EngineError } from "../src/internal/engine.ts";
import * as PhysicalCall from "../src/internal/execution/attempt.ts";
import * as LogicalCall from "../src/internal/execution/call.ts";
import { Suspended } from "../src/internal/execution/replay.ts";
import * as Work from "../src/internal/execution/work.ts";
import * as Fn from "../src/internal/fn.ts";
import * as Pipeline from "../src/internal/registration/pipeline.ts";
import * as PipelinePlan from "../src/internal/registration/plan.ts";
import * as Worker from "../src/internal/worker/worker.ts";
import { Storage } from "./sqlite.ts";

const Job = Fn.make("Job", {
  input: Schema.Int,
  output: Schema.Int,
  error: Schema.String,
  retry: { maxAttempts: 2 },
  run: (n) => Effect.succeed(n),
});

const logicalCalls = table(
  "logicalCalls",
  LogicalCall.LogicalCall(Job.input, Fn.status(Job.output, Job.error)),
  {
    key: (call) => call.logicalCallId,
  },
);

const physicalCalls = table("physicalCalls", PhysicalCall.PhysicalCall(Job), {
  key: (call) => call.physicalCallId,
});

function queued(logicalCallId: string): LogicalCall.LogicalCall {
  return {
    functionId: Job.id,
    sequence: 0,
    logicalCallId,
    input: 0,
    memoKey: logicalCallId,
    since: undefined,
    attempt: 0,
    readyAt: 0,
    trace: undefined,
    status: { _tag: "Queued" },
  };
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const unreachable = EngineError.make({ cause: "unreachable" });
const Budget = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }));

it.effect.prop(
  "a call's status follows from how its last attempt ended, across stops, restarts and new budgets",
  {
    moves: Arbitrary.array(
      Arbitrary.all({
        type: Arbitrary.schema(
          Schema.Literals(["success", "failure", "lost", "suspend", "reject", "stop", "restart"]),
        ),
        // A restart can deploy a new policy.
        budget: Arbitrary.schema(Budget),
      }),
      { maxLength: 24 },
    ),
    initial: Arbitrary.schema(Budget),
  },
  ({ moves, initial }) =>
    Effect.gen(function* () {
      const db = yield* Database;
      yield* db.define(logicalCalls, physicalCalls);
      const logicalCallId = uuid(0);
      let call = queued(logicalCallId);
      let retry = { maxAttempts: initial, initialDelay: 100 };
      let readyAt = 0;

      const finishedCalls: PhysicalCall.PhysicalCall[] = [];

      let attempt = 0;
      let ended: "none" | "failure" | "lost" | "suspend" = "none";

      const reopened = () => {
        if (ended === "none") {
          return "Queued";
        }

        if (ended === "suspend") {
          return "Suspended";
        }

        if (attempt < retry.maxAttempts) {
          return "Retrying";
        }

        return ended === "failure" ? "Failed" : "Indeterminate";
      };

      for (const [step, move] of moves.entries()) {
        if (LogicalCall.settled(call)) {
          expect(LogicalCall.recover(call, undefined, retry, step)).toBe(call);
          expect(LogicalCall.demand(call, -1, () => queued("other"))).toBe(call);
          expect(() => LogicalCall.abandon(call)).toThrow(/Cannot abandon/);
          expect(() => LogicalCall.start(call, attempt)).toThrow(/Cannot start/);
          expect(() => LogicalCall.stop(call, unreachable)).toThrow(/Cannot stop/);
          expect(() => LogicalCall.settle(call, undefined, retry, step)).toThrow(/Cannot settle/);
          continue;
        }

        if (move.type === "restart") {
          retry = { ...retry, maxAttempts: move.budget };
          const last = finishedCalls.at(-1);

          call = LogicalCall.recover(
            call,
            last && { reply: PhysicalCall.replyOf(last, last.calls[0]) },
            retry,
            step,
          );

          expect(call.status._tag).toBe(reopened());

          if (reopened() === "Retrying") {
            readyAt = step + 100 * 2 ** (attempt - 1);
          }

          expect(call.attempt).toBe(attempt);
        } else if (call.status._tag === "Stopped") {
          expect(() => LogicalCall.start(call, attempt)).toThrow(/Cannot start/);
        } else if (move.type === "stop") {
          call = LogicalCall.stop(call, unreachable);
          expect(call.status).toEqual({ _tag: "Stopped", reason: "unreachable" });
        } else {
          const replay = ended === "suspend";

          if (!replay) {
            attempt++;
          }

          expect(call.readyAt).toBe(readyAt);

          // Resuming a suspension continues an attempt that already started.
          if (!replay) {
            expect(attempt).toBeLessThanOrEqual(retry.maxAttempts);
          }

          const physicalCallId = uuid(step);

          const running = PhysicalCall.running(Job.id, physicalCallId, step, [
            { ...call, attempt },
          ]);

          call = LogicalCall.start(call, attempt);
          expect(call.attempt).toBe(attempt);
          expect(call.status._tag).toBe("Running");

          const reply = Match.value(move.type).pipe(
            Match.when("suspend", () =>
              Suspended.make({ calls: [{ functionId: Job.id, input: step }] }),
            ),
            Match.when("success", () => Result.succeed(step)),
            Match.when("failure", () => Result.fail("boom")),
            Match.whenOr("lost", "reject", () => undefined),
            Match.exhaustive,
          );

          const outcome =
            reply === undefined
              ? PhysicalCall.Outcome.Unknown()
              : PhysicalCall.Outcome.Replied({ replies: [reply] });

          const finished = PhysicalCall.finish(running, outcome, step + 1);
          finishedCalls.push(finished);

          if (move.type === "reject") {
            ended = "lost";
            call = LogicalCall.stop(call, unreachable);
          } else {
            call = LogicalCall.settle(call, PhysicalCall.replyAt(outcome, 0), retry, step + 1);

            if (move.type === "success") {
              expect(call.status).toEqual({ _tag: "Succeeded", value: step });
            } else {
              ended = move.type;
              expect(call.status._tag).toBe(reopened());

              if (reopened() === "Retrying") {
                readyAt = step + 1 + 100 * 2 ** (attempt - 1);
              }
            }
          }

          if (call.status._tag === "Failed") {
            expect(call.status.error).toBe("boom");
          }

          if (move.type === "suspend") {
            expect(call.attempt).toBe(attempt);
            expect(LogicalCall.abandon(call).status._tag).toBe("Indeterminate");
            expect(finished.calls[0].result).toEqual(Option.none());
          }
        }

        const latest = finishedCalls.find((item) => item.physicalCallId === uuid(step));

        yield* db.transaction(
          Effect.gen(function* () {
            const tx = yield* Transaction;
            yield* tx.put(logicalCalls, call);

            if (latest) {
              yield* tx.put(physicalCalls, latest);
            }
          }),
        );

        const stored = yield* db.get(logicalCalls, logicalCallId);
        const batch = yield* db.get(physicalCalls, uuid(step));
        expect(batch).toEqual(latest);

        // A function's history doesn't show why a call is retrying.
        const status = call.status._tag === "Retrying" ? { _tag: "Retrying" } : call.status;
        expect(stored).toEqual({ ...call, status });
        // The engine continues from what it stored.
        call = stored!;
      }
    }).pipe(Effect.provide(Storage)),
);

it("a shared physical call retries only the input with budget left", () => {
  const rpc = Worker.make(Job)[Worker.Rpcs].requests.get(Job.id)!;

  const calls = new Map([
    ["a", { ...queued("a"), attempt: 1, status: { _tag: "Retrying" as const, error: "busy" } }],
    ["b", queued("b")],
  ]);

  const finishedCalls: PhysicalCall.PhysicalCall[] = [];

  const { retry } = Context.get(rpc.annotations, Fn.Requirements);
  let pending = [...calls.values()];
  let batch = 0;

  while (Arr.isArrayNonEmpty(pending)) {
    const items = Arr.map(pending, (call) => ({ ...call, attempt: call.attempt + 1 }));

    const running = PhysicalCall.running(Job.id, `p${++batch}`, batch, items);
    const replies = items.map(() => (batch === 1 ? Result.fail("boom") : Result.succeed(2)));

    const outcome = PhysicalCall.Outcome.Replied({ replies });
    const finished = PhysicalCall.finish(running, outcome, batch + 1);

    finishedCalls.push(finished);
    pending = [];

    for (const [index, { logicalCallId, attempt }] of finished.calls.entries()) {
      const call = LogicalCall.start(calls.get(logicalCallId)!, attempt);
      const next = LogicalCall.settle(call, PhysicalCall.replyAt(outcome, index), retry, batch + 1);
      calls.set(logicalCallId, next);

      if (LogicalCall.Status.guards.Retrying(next.status)) {
        pending.push(next);
      }
    }
  }

  expect(finishedCalls).toMatchObject([
    {
      calls: [
        { logicalCallId: "a", attempt: 2 },
        { logicalCallId: "b", attempt: 1 },
      ],
    },
    { calls: [{ logicalCallId: "b", attempt: 2 }] },
  ]);

  expect(calls.get("a")!.status).toEqual({ _tag: "Failed", error: "boom" });
  expect(calls.get("b")!.status).toEqual({ _tag: "Succeeded", value: 2 });
});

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
    const { calls, dependencies } = plan;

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
      ...queued(uuid(n)),
      sequence: n,
      attempt: 1,
      status,
    }));

    const db = yield* Database;
    yield* db.define(...plan.tables, ...work.definitions);

    yield* db.transaction(
      Effect.gen(function* () {
        const tx = yield* Transaction;

        for (const [n, call] of stored.entries()) {
          yield* tx.put(calls, call);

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
