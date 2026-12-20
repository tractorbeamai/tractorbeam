import { expect, it } from "@effect/vitest";
import { Fn } from "@tractorbeam/sdk";
import { Suspended } from "@tractorbeam/sdk/WorkerProtocol";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Execution from "../src/internal/execution.ts";

const Job = Fn.make("Job", {
  input: Schema.Int,
  output: Schema.Int,
  error: Schema.String,
  run: (n) => Effect.succeed(n),
});

// What the dispatcher and the engine's restart path can do to one call.
// The driver applies each move only where that path would, except that it
// keeps sending every event to a settled call.
const Move = Schema.Union([
  Schema.TaggedStruct("Start", {}),
  Schema.TaggedStruct("Reply", {
    outcome: Schema.Literals(["success", "failure", "lost", "suspend"]),
  }),
  Schema.TaggedStruct("Abandon", {}),
  Schema.TaggedStruct("Restart", {}),
]);

it.effect.prop(
  "a call's transitions stay within its retry budget and stop once it settles",
  {
    moves: Arbitrary.array(Arbitrary.schema(Move), { maxLength: 24 }),
    budget: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
  },
  ({ moves, budget }) =>
    Effect.gen(function* () {
      const record = Execution.record(Job);
      const logicalCallId = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

      let call: Execution.RecordedCall = {
        functionId: Job.id,
        input: 0,
        key: "0",
        since: undefined,
        retain: false,
        logicalCallId,
        attempts: [],
        status: "queued",
      };

      const attempts: number[] = [];
      let attempt = 0;

      for (const [step, move] of moves.entries()) {
        const before = call;
        const settled = before.status === "settled";
        const running = before.status === "running";

        if (move._tag === "Start" && !running && !settled) {
          if (before.status !== "suspended") {
            attempt++;
          }

          attempts.push(attempt);
        }

        call = yield* Match.valueTags(move, {
          Start: () =>
            running
              ? Effect.succeed(before)
              : record(
                  before,
                  Execution.Event.Started({
                    logicalCallId,
                    report: { physicalCallId: `p${step}`, startedAt: step, attempt },
                  }),
                ),
          Reply: ({ outcome }) => {
            if (!running && !settled) {
              return Effect.succeed(before);
            }

            const { physicalCallId, startedAt } = before.attempts.at(-1) ?? {
              physicalCallId: "none",
              startedAt: 0,
            };

            return record(
              before,
              Execution.Event.Replied({
                logicalCallId,
                retry: attempt < budget && (outcome === "failure" || outcome === "lost"),
                report: {
                  attempt,
                  physicalCallId,
                  startedAt,
                  completedAt: step,
                  reply: Match.value(outcome).pipe(
                    Match.when("suspend", () =>
                      Suspended.make({ calls: [{ functionId: "Child", input: step }] }),
                    ),
                    Match.when("success", () => Result.succeed(attempt)),
                    Match.when("failure", () => Result.fail("boom")),
                    Match.orElse(() => undefined),
                  ),
                },
              }),
            );
          },
          Abandon: () => Effect.succeed(Execution.transition(before, Execution.Event.Abandoned())),
          Restart: () =>
            Effect.succeed(Execution.transition(before, Execution.Event.Resumed({ budget }))),
        });

        const last = call.attempts.at(-1);

        if (settled) {
          expect(call).toBe(before);
        }

        // Only the latest attempt can change; earlier ones are history.
        expect(call.attempts.length).toBeGreaterThanOrEqual(before.attempts.length);

        expect(call.attempts.slice(0, before.attempts.length - 1)).toEqual(
          before.attempts.slice(0, -1),
        );

        expect(attempt).toBeLessThanOrEqual(budget);

        if (before.status === "suspended" && move._tag === "Restart") {
          expect(call.status).toBe("suspended");
        }

        if (call.status === "queued") {
          expect(attempt).toBeLessThan(budget);
        }

        if (call.status === "running") {
          expect(last?.completedAt).toBeUndefined();
        }

        if (call.status === "retrying") {
          expect(last?.completedAt).toBeDefined();
          expect(last?.reply?._tag).not.toBe("Success");
        }
      }

      // Only a settled call exposes an outcome, and its last attempt decides it.
      const sources = new Map<string, readonly unknown[]>();
      yield* Execution.inspect(Job, [call], () => true, sources);
      const [row] = sources.get(Job.logicalCalls.id) as { status: string; outcome: unknown }[];
      expect(sources.get(Job.attempts.id)).toMatchObject(attempts.map((n) => ({ attempt: n })));
      const result = call.attempts.at(-1)?.reply;

      if (call.status !== "settled") {
        expect(row).toMatchObject({ status: call.status, outcome: Option.none() });
      } else if (result === undefined || result._tag === "Suspended") {
        expect(row).toMatchObject({ status: "indeterminate", outcome: Option.none() });
      } else {
        expect(row).toMatchObject({
          status: Result.isSuccess(result) ? "succeeded" : "failed",
          outcome: Option.some(result),
        });
      }
    }),
);
