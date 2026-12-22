import { expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Database, table, Transaction } from "../src/internal/database.ts";
import * as Fn from "../src/internal/fn.ts";
import * as LogicalCall from "../src/internal/logicalCall.ts";
import * as PhysicalCall from "../src/internal/physicalCall.ts";
import * as Replay from "../src/internal/replay.ts";
import * as SqlDatabase from "../src/internal/sqlDatabase.ts";
import * as Worker from "../src/internal/worker.ts";
import { Suspended } from "../src/internal/workerProtocol.ts";

const Job = Fn.make("Job", {
  input: Schema.Int,
  output: Schema.Int,
  error: Schema.String,
  retry: { maxAttempts: 2 },
  run: (n) => Effect.succeed(n),
});

const logicalCalls = table("logicalCalls", LogicalCall.LogicalCall(Job), {
  key: (call) => call.logicalCallId,
});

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
    status: { _tag: "Queued" },
  };
}

it.effect.prop(
  "replay preserves the ordinal, restart respects the budget and terminal statuses survive storage",
  {
    moves: Arbitrary.array(
      Arbitrary.schema(
        Schema.Literals(["success", "failure", "lost", "suspend", "restart", "abandon"]),
      ),
      { maxLength: 24 },
    ),
    budget: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
  },
  ({ moves, budget }) =>
    Effect.gen(function* () {
      const db = yield* Database;
      yield* db.define(logicalCalls, physicalCalls);
      const logicalCallId = "a";
      let call = queued(logicalCallId);

      // Every child settles at once, so only the parent is ever unsettled.
      const unsettled = { calls: new Map([[logicalCallId, call]]), requests: new Map() };
      const edges: LogicalCall.Dependency[] = [];
      const children = new Map<string, LogicalCall.LogicalCall>();

      const finishedCalls = new Map<string, PhysicalCall.PhysicalCall>();

      let attempt = 0;
      let replay = false;
      const functions = new Map([[Job.id, Job]]);

      for (const [step, move] of moves.entries()) {
        if (LogicalCall.settled(call)) {
          expect(LogicalCall.recover(call, budget)).toBe(call);
          expect(LogicalCall.abandon(call)).toBe(call);
          expect(() => LogicalCall.start(call)).toThrow(/Cannot start/);
          expect(() => LogicalCall.reject(call)).toThrow(/Cannot reject/);
          expect(() => LogicalCall.settle(call, undefined, budget)).toThrow(/Cannot settle/);
          continue;
        }

        if (move === "restart" || move === "abandon") {
          call = move === "restart" ? LogicalCall.recover(call, budget) : LogicalCall.abandon(call);

          if (move === "restart" && replay) {
            expect(call.status._tag).toBe("Suspended");
          }
        } else {
          if (!replay) {
            attempt++;
          }

          const pending = LogicalCall.next(
            call,
            { maxAttempts: budget, initialDelay: 100 },
            unsettled,
          )!;

          expect(pending.delay).toBe(replay ? 0 : [0, 100, 200][attempt - 1]);

          const next = yield* Replay.prepare(pending, functions, edges, (edge) =>
            Effect.succeed(children.get(edge.childLogicalCallId)!),
          );

          expect(next.attempt).toBe(attempt);
          expect(attempt).toBeLessThanOrEqual(budget);
          const physicalCallId = `p${step}`;
          const running = PhysicalCall.running(Job.id, physicalCallId, step, [next]);
          call = LogicalCall.start(call);
          expect(call.attempt).toBe(attempt);
          expect(call.status._tag).toBe("Running");

          const reply = Match.value(move).pipe(
            Match.when("suspend", () =>
              Suspended.make({ calls: [{ functionId: Job.id, input: step }] }),
            ),
            Match.when("success", () => Result.succeed(step)),
            Match.when("failure", () => Result.fail("boom")),
            Match.when("lost", () => undefined),
            Match.exhaustive,
          );

          const retry = attempt < budget && (move === "failure" || move === "lost");

          const outcome =
            reply === undefined
              ? PhysicalCall.Outcome.Unknown()
              : PhysicalCall.Outcome.Replied({ replies: [reply] });

          const finished = PhysicalCall.finish(running, outcome, step + 1);
          finishedCalls.set(physicalCallId, finished);
          call = LogicalCall.settle(call, PhysicalCall.replyAt(outcome, 0), budget);
          replay = move === "suspend";

          if (replay) {
            const child = {
              ...queued(`child${step}`),
              status: { _tag: "Succeeded" as const, value: step },
            };

            children.set(child.logicalCallId, child);

            const added = yield* Replay.bind(
              call,
              physicalCallId,
              reply,
              functions,
              unsettled.requests,
              () => Effect.succeed(child),
            );

            edges.push(...added);
            unsettled.requests.set(logicalCallId, edges);
            expect(LogicalCall.next(call, { maxAttempts: budget }, unsettled)).toBeDefined();

            expect(finished.calls[0].result).toEqual(Option.none());
          }

          if (retry) {
            expect(call.status._tag).toBe("Retrying");
          }

          if (move === "success") {
            expect(call.status).toEqual({ _tag: "Succeeded", value: step });
          }

          if (!retry && move === "failure") {
            expect(call.status).toEqual({ _tag: "Failed", error: "boom" });
          }

          if (!retry && move === "lost") {
            expect(call.status._tag).toBe("Indeterminate");
          }
        }

        unsettled.calls.set(logicalCallId, call);
        const latest = finishedCalls.get(`p${step}`);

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
        const batch = yield* db.get(physicalCalls, `p${step}`);
        expect(stored).toEqual(call);
        expect(batch).toEqual(latest);
      }
    }).pipe(Effect.provide(SqlDatabase.layerMemory)),
);

it("a shared physical call retries only the input with budget left", () => {
  const rpc = Worker.make(Job)[Worker.Rpcs].requests.get(Job.id)!;

  const calls = new Map([
    ["a", { ...queued("a"), attempt: 1 }],
    ["b", queued("b")],
  ]);

  const finishedCalls: PhysicalCall.PhysicalCall[] = [];

  const budget = Context.get(rpc.annotations, Fn.Requirements).retry.maxAttempts;
  let pending = [...calls.values()];
  let batch = 0;

  while (Arr.isArrayNonEmpty(pending)) {
    const items = Arr.map(pending, (call) =>
      LogicalCall.next(call, { maxAttempts: budget }, { calls, requests: new Map() })!,
    );

    const running = PhysicalCall.running(Job.id, `p${++batch}`, batch, items);
    const replies = items.map(() => (batch === 1 ? Result.fail("boom") : Result.succeed(2)));

    const outcome = PhysicalCall.Outcome.Replied({ replies });
    const finished = PhysicalCall.finish(running, outcome, batch + 1);

    finishedCalls.push(finished);
    pending = [];

    for (const [index, { logicalCallId }] of finished.calls.entries()) {
      const call = LogicalCall.start(calls.get(logicalCallId)!);
      const next = LogicalCall.settle(call, PhysicalCall.replyAt(outcome, index), budget);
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
