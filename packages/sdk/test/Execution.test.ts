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
import { EngineError } from "../src/internal/pipelineEngine.ts";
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

      // Every child settles at once, so only the parent is ever unsettled.
      const unsettled = { calls: new Map([[logicalCallId, call]]), requests: new Map() };
      const edges: LogicalCall.Dependency[] = [];
      const children = new Map<string, LogicalCall.LogicalCall>();
      const finishedCalls: PhysicalCall.PhysicalCall[] = [];
      const functions = new Map([[Job.id, Job]]);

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
          expect(LogicalCall.abandon(call, unsettled.requests, new Set())).toBe(call);
          expect(() => LogicalCall.start(call)).toThrow(/Cannot start/);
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
          expect(LogicalCall.next(call, unsettled)).toBeUndefined();
        } else if (move.type === "stop") {
          call = LogicalCall.stop(call, unreachable);
          expect(call.status).toEqual({ _tag: "Stopped", reason: "unreachable" });
        } else {
          const replay = ended === "suspend";

          if (!replay) {
            attempt++;
          }

          const pending = LogicalCall.next(call, unsettled)!;
          expect(pending.readyAt).toBe(readyAt);

          const next = yield* Replay.prepare(pending, functions, edges, (edge) =>
            Effect.succeed(children.get(edge.childLogicalCallId)!),
          );

          expect(next.attempt).toBe(attempt);

          // Resuming a suspension continues an attempt that already started.
          if (!replay) {
            expect(attempt).toBeLessThanOrEqual(retry.maxAttempts);
          }

          const physicalCallId = uuid(step);
          const running = PhysicalCall.running(Job.id, physicalCallId, step, [next]);
          call = LogicalCall.start(call);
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
            expect(LogicalCall.next(call, unsettled)).toBeDefined();
            expect(LogicalCall.abandon(call, unsettled.requests, new Set())).toBe(call);

            const lost = new Set([child.logicalCallId]);
            const abandoned = LogicalCall.abandon(call, unsettled.requests, lost);
            expect(abandoned.status._tag).toBe("Indeterminate");
            expect(finished.calls[0].result).toEqual(Option.none());
          }
        }

        unsettled.calls.set(logicalCallId, call);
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
    }).pipe(Effect.provide(SqlDatabase.layerMemory)),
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
    const items = Arr.map(pending, (call) =>
      LogicalCall.next(call, { calls, requests: new Map() })!,
    );

    const running = PhysicalCall.running(Job.id, `p${++batch}`, batch, items);
    const replies = items.map(() => (batch === 1 ? Result.fail("boom") : Result.succeed(2)));

    const outcome = PhysicalCall.Outcome.Replied({ replies });
    const finished = PhysicalCall.finish(running, outcome, batch + 1);

    finishedCalls.push(finished);
    pending = [];

    for (const [index, { logicalCallId }] of finished.calls.entries()) {
      const call = LogicalCall.start(calls.get(logicalCallId)!);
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
