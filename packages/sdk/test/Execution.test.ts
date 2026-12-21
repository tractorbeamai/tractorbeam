import { expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Execution from "../src/internal/execution.ts";
import * as Fn from "../src/internal/fn.ts";
import * as Replay from "../src/internal/replay.ts";
import { layerMemory, Storage, Transaction } from "../src/internal/storage.ts";
import * as Worker from "../src/internal/worker.ts";
import { Suspended } from "../src/internal/workerProtocol.ts";

const Job = Fn.make("Job", {
  input: Schema.Int,
  output: Schema.Int,
  error: Schema.String,
  retry: { maxAttempts: 2 },
  run: (n) => Effect.succeed(n),
});

const logical = { id: "logical", schema: Execution.LogicalCall(Job) };
const physical = { id: "physical", schema: Execution.PhysicalCall(Job) };

function queued(logicalCallId: string): Execution.LogicalCall {
  return {
    functionId: Job.id,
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
      const db = yield* Storage;
      const logicalCallId = "a";
      let call = queued(logicalCallId);

      const history: Execution.History = {
        logical: new Map([[logicalCallId, call]]),
        physical: new Map(),
        dependencies: new Map(),
      };

      let attempt = 0;
      let replay = false;
      const functions = new Map([[Job.id, Job]]);

      for (const [step, move] of moves.entries()) {
        if (Execution.settled(call)) {
          expect(Execution.recover(call, budget)).toBe(call);
          expect(Execution.abandon(call)).toBe(call);
          expect(() => Execution.start(call)).toThrow(/Cannot start/);
          expect(() => Execution.reject(call)).toThrow(/Cannot reject/);
          expect(() => Execution.settle(call, undefined, budget)).toThrow(/Cannot settle/);
          continue;
        }

        if (move === "restart" || move === "abandon") {
          call = move === "restart" ? Execution.recover(call, budget) : Execution.abandon(call);

          if (move === "restart" && replay) {
            expect(call.status._tag).toBe("Suspended");
          }
        } else {
          if (!replay) {
            attempt++;
          }

          const pending = Execution.next(
            call,
            { maxAttempts: budget, initialDelay: 100 },
            history,
          )!;

          expect(pending.delay).toBe(replay ? 0 : [0, 100, 200][attempt - 1]);
          const next = yield* Replay.prepare(pending, functions, history);
          expect(next.attempt).toBe(attempt);
          expect(attempt).toBeLessThanOrEqual(budget);
          const physicalCallId = `p${step}`;
          const running = Execution.running(Job.id, physicalCallId, step, [next]);
          call = Execution.start(call);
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
              ? Execution.Outcome.Unknown()
              : Execution.Outcome.Replied({ replies: [reply] });

          const finished = Execution.finish(running, outcome, step + 1);
          history.physical.set(physicalCallId, finished);
          call = Execution.settle(call, finished.calls[0].reply, budget);
          replay = move === "suspend";

          if (replay) {
            const child = {
              ...queued(`child${step}`),
              status: { _tag: "Succeeded" as const, value: step },
            };

            history.logical.set(child.logicalCallId, child);
            yield* Replay.bind(call, physicalCallId, reply, functions, history, () => child);
            expect(Execution.next(call, { maxAttempts: budget }, history)).toBeDefined();

            expect(history.physical.get(physicalCallId)!.calls[0].reply).toEqual(
              Suspended.make({ calls: [{ functionId: Job.id, input: step }] }),
            );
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

        history.logical.set(logicalCallId, call);
        const invocations = [...history.physical.values()];

        yield* db.commit(
          Effect.gen(function* () {
            const tx = yield* Transaction;
            yield* tx.replace(logical, [call]);
            yield* tx.replace(physical, invocations);
          }),
        );

        const stored = yield* db.snapshot(logical);
        const batches = yield* db.snapshot(physical);
        expect(stored.rows).toEqual([call]);
        expect(batches.rows).toEqual(invocations);
      }
    }).pipe(Effect.provide(layerMemory)),
);

it.effect("a shared physical call retries only the input with budget left", () =>
  Effect.gen(function* () {
    const rpc = Worker.make(Job)[Worker.Rpcs].requests.get(Job.id)!;

    const history: Execution.History = {
      logical: new Map([
        ["a", { ...queued("a"), attempt: 1 }],
        ["b", queued("b")],
      ]),
      physical: new Map(),
      dependencies: new Map(),
    };

    const budget = Context.get(rpc.annotations, Fn.Requirements).retry.maxAttempts;
    const functions = new Map([[Job.id, Job]]);
    let pending = [...history.logical.values()];
    let batch = 0;

    while (Arr.isArrayNonEmpty(pending)) {
      const items = yield* Effect.forEach(
        pending,
        (call) =>
          Replay.prepare(
            Execution.next(call, { maxAttempts: budget }, history)!,
            functions,
            history,
          ),
        { concurrency: 1 },
      );

      const running = Execution.running(Job.id, `p${++batch}`, batch, items);
      const replies = items.map(() => (batch === 1 ? Result.fail("boom") : Result.succeed(2)));
      const finished = Execution.finish(running, Execution.Outcome.Replied({ replies }), batch + 1);
      history.physical.set(finished.physicalCallId, finished);
      pending = [];

      for (const { logicalCallId, reply } of finished.calls) {
        const call = Execution.start(history.logical.get(logicalCallId)!);
        const next = Execution.settle(call, reply, budget);
        history.logical.set(logicalCallId, next);

        if (Execution.Status.guards.Retrying(next.status)) {
          pending.push(next);
        }
      }
    }

    expect([...history.physical.values()]).toMatchObject([
      {
        calls: [
          { logicalCallId: "a", attempt: 2 },
          { logicalCallId: "b", attempt: 1 },
        ],
      },
      { calls: [{ logicalCallId: "b", attempt: 2 }] },
    ]);

    expect(history.logical.get("a")!.status).toEqual({ _tag: "Failed", error: "boom" });
    expect(history.logical.get("b")!.status).toEqual({ _tag: "Succeeded", value: 2 });
  }),
);
