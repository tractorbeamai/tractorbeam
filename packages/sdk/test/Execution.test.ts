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
import * as Invocation from "../src/internal/invocation.ts";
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

const invocations = { id: "invocations", schema: Invocation.Invocation(Job) };
const execution = { id: "execution", schema: Execution.Execution(Job) };

function queued(invocationId: string): Invocation.Invocation {
  return {
    functionId: Job.id,
    invocationId,
    input: 0,
    memoKey: invocationId,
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
      const invocationId = "a";
      let call = queued(invocationId);

      const history: Invocation.History = {
        invocations: new Map([[invocationId, call]]),
        executions: new Map(),
        dependencies: new Map(),
      };

      let attempt = 0;
      let replay = false;
      const functions = new Map([[Job.id, Job]]);

      for (const [step, move] of moves.entries()) {
        if (Invocation.settled(call)) {
          expect(Invocation.recover(call, budget)).toBe(call);
          expect(Invocation.abandon(call)).toBe(call);
          expect(() => Invocation.start(call)).toThrow(/Cannot start/);
          expect(() => Invocation.reject(call)).toThrow(/Cannot reject/);
          expect(() => Invocation.settle(call, undefined, budget)).toThrow(/Cannot settle/);
          continue;
        }

        if (move === "restart" || move === "abandon") {
          call = move === "restart" ? Invocation.recover(call, budget) : Invocation.abandon(call);

          if (move === "restart" && replay) {
            expect(call.status._tag).toBe("Suspended");
          }
        } else {
          if (!replay) {
            attempt++;
          }

          const pending = Invocation.next(
            call,
            { maxAttempts: budget, initialDelay: 100 },
            history,
          )!;

          expect(pending.delay).toBe(replay ? 0 : [0, 100, 200][attempt - 1]);
          const next = yield* Replay.prepare(pending, functions, history);
          expect(next.attempt).toBe(attempt);
          expect(attempt).toBeLessThanOrEqual(budget);
          const executionId = `p${step}`;
          const running = Execution.running(Job.id, executionId, step, [next]);
          call = Invocation.start(call);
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
          history.executions.set(executionId, finished);
          call = Invocation.settle(call, finished.invocations[0].reply, budget);
          replay = move === "suspend";

          if (replay) {
            const child = {
              ...queued(`child${step}`),
              status: { _tag: "Succeeded" as const, value: step },
            };

            history.invocations.set(child.invocationId, child);
            yield* Replay.bind(call, executionId, reply, functions, history, () => child);
            expect(Invocation.next(call, { maxAttempts: budget }, history)).toBeDefined();

            expect(history.executions.get(executionId)!.invocations[0].reply).toEqual(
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

        history.invocations.set(invocationId, call);
        const executions = [...history.executions.values()];

        yield* db.commit(
          Effect.gen(function* () {
            const tx = yield* Transaction;
            yield* tx.replace(invocations, [call]);
            yield* tx.replace(execution, executions);
          }),
        );

        const stored = yield* db.snapshot(invocations);
        const batches = yield* db.snapshot(execution);
        expect(stored.rows).toEqual([call]);
        expect(batches.rows).toEqual(executions);
      }
    }).pipe(Effect.provide(layerMemory)),
);

it.effect("a shared execution retries only the input with budget left", () =>
  Effect.gen(function* () {
    const rpc = Worker.make(Job)[Worker.Rpcs].requests.get(Job.id)!;

    const history: Invocation.History = {
      invocations: new Map([
        ["a", { ...queued("a"), attempt: 1 }],
        ["b", queued("b")],
      ]),
      executions: new Map(),
      dependencies: new Map(),
    };

    const budget = Context.get(rpc.annotations, Fn.Requirements).retry.maxAttempts;
    const functions = new Map([[Job.id, Job]]);
    let pending = [...history.invocations.values()];
    let batch = 0;

    while (Arr.isArrayNonEmpty(pending)) {
      const items = yield* Effect.forEach(
        pending,
        (call) =>
          Replay.prepare(
            Invocation.next(call, { maxAttempts: budget }, history)!,
            functions,
            history,
          ),
        { concurrency: 1 },
      );

      const running = Execution.running(Job.id, `p${++batch}`, batch, items);
      const replies = items.map(() => (batch === 1 ? Result.fail("boom") : Result.succeed(2)));
      const finished = Execution.finish(running, Execution.Outcome.Replied({ replies }), batch + 1);
      history.executions.set(finished.executionId, finished);
      pending = [];

      for (const { invocationId, reply } of finished.invocations) {
        const call = Invocation.start(history.invocations.get(invocationId)!);
        const next = Invocation.settle(call, reply, budget);
        history.invocations.set(invocationId, next);

        if (Invocation.Status.guards.Retrying(next.status)) {
          pending.push(next);
        }
      }
    }

    expect([...history.executions.values()]).toMatchObject([
      {
        invocations: [
          { invocationId: "a", attempt: 2 },
          { invocationId: "b", attempt: 1 },
        ],
      },
      { invocations: [{ invocationId: "b", attempt: 2 }] },
    ]);

    expect(history.invocations.get("a")!.status).toEqual({ _tag: "Failed", error: "boom" });
    expect(history.invocations.get("b")!.status).toEqual({ _tag: "Succeeded", value: 2 });
  }),
);
