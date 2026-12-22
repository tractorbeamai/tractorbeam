import type { SchedStrategy } from "@anomaly/tear/host/effect";
import { expect, it } from "@effect/vitest";
import { Fn, Inbox, Pipeline, Query, View } from "@tractorbeam/sdk";
import { sometimes } from "@tractorbeam/testing/Sometimes";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { Choices } from "./internal/generatedQueries.ts";
import type { Engine } from "./internal/properties.ts";
import { multiset } from "./internal/rows.ts";
import { simulate } from "./internal/simulate.ts";

const between = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

const maxAttempts = 2;
const parents = 4;
const leaves = 3;

// What each attempt at a leaf does. A lost attempt never replies, so it times out.
const attempts = Arbitrary.array(Arbitrary.schema(Schema.Literals(["ok", "fail", "lost"])), {
  minLength: maxAttempts,
  maxLength: maxAttempts,
});

// Each stage calls its children together and waits for all of them.
const stages = Arbitrary.array(
  Arbitrary.array(between(0, parents + leaves - 1), { minLength: 1, maxLength: 3 }),
  { minLength: 1, maxLength: 2 },
);

/**
 * Runs handlers that call shared children in generated graphs, while leaves
 * fail, time out and retry. Handlers take long enough for a child to settle
 * while its parent replays and for one parent to request a child another
 * started. Every call must reach the outcome its graph determines, whatever
 * order the fibers run in.
 */
export function suite<E>(name: string, engine: Engine<never, E>, strategy: SchedStrategy) {
  it.effect.prop(
    `${name}: nested calls reach the same outcomes in any order`,
    {
      seed: between(0, 2 ** 31 - 1),
      outcomes: Arbitrary.array(attempts, { minLength: leaves, maxLength: leaves }),
      graph: Arbitrary.array(stages, { minLength: parents, maxLength: parents }),
      requests: Arbitrary.array(between(0, parents - 1), { minLength: 4, maxLength: 8 }),
      script: Arbitrary.array(between(0, 65535), { minLength: 40, maxLength: 160 }),
    },
    ({ seed, outcomes, graph, requests, script }) =>
      Effect.gen(function* () {
        const c = new Choices(script);
        const log: string[] = [];

        const report = (message: string) => `${message}\n\nSimulation:\n${log.join("\n")}`;
        const fail = (message: string) => expect.fail(report(message));

        // A parent calls only parents after it, so the graph has no cycles.
        const target = (parent: number, child: number) =>
          child < parents && child > parent ? { parent: child } : { leaf: child % leaves };

        const started = outcomes.map(() => 0);

        const Leaf = Fn.make("Leaf", {
          input: Schema.Int,
          output: Schema.String,
          error: Schema.String,
          timeout: "3 seconds",
          retry: { maxAttempts, initialDelay: "1 second" },
          run: (leaf) =>
            Effect.gen(function* () {
              const outcome = outcomes[leaf]![started[leaf]!++];
              log.push(`  leaf ${leaf}: ${outcome}`);

              if (outcome === "lost") {
                return yield* Effect.never;
              }

              yield* Effect.sleep([0, 100, 1000, 2000][c.pick(4)]!);
              return outcome === "ok" ? `leaf${leaf}` : yield* Effect.fail("failed");
            }),
        });

        const Parent = Fn.make("Parent", { input: Schema.Int, output: Schema.String });
        const work = Effect.suspend(() => Effect.sleep([0, 500, 3000, 9000][c.pick(4)]!));
        const passes = new Map<number, number>();

        const ParentLive = Parent.toLayer({
          retry: { maxAttempts },
          run: Effect.fn("Parent")(function* (parent: number) {
            log.push(`  parent ${parent}`);
            passes.set(parent, (passes.get(parent) ?? 0) + 1);
            const lines: string[] = [];
            yield* work;

            for (const stage of graph[parent]!) {
              const results = yield* Fn.all(
                stage.map((child) => {
                  const call = target(parent, child);

                  return call.parent === undefined
                    ? Leaf(call.leaf).pipe(Effect.catch((error) => Effect.succeed(error)))
                    : Parent(call.parent);
                }),
              );

              lines.push(...results);
              yield* work;
            }

            return `parent${parent}(${lines.join()})`;
          }),
        });

        // Undefined stands for an indeterminate call, which its parents inherit.
        const leafValue = (leaf: number) => {
          const settled = outcomes[leaf]!.find((o) => o === "ok") ?? outcomes[leaf]!.at(-1);
          return { ok: `leaf${leaf}`, fail: "failed", lost: undefined }[settled!];
        };

        const parentValue = (parent: number): string | undefined => {
          const lines = graph[parent]!.flat().map((child) => {
            const call = target(parent, child);
            return call.parent === undefined ? leafValue(call.leaf) : parentValue(call.parent);
          });

          return lines.includes(undefined) ? undefined : `parent${parent}(${lines.join()})`;
        };

        const Requests = Inbox.make("Requests", {
          schema: Schema.Struct({ id: Schema.Int, parent: Schema.Int }),
        });

        const answers = Query.from(Requests).select((r) => ({
          id: r.id,
          text: Parent.call(r.parent),
        }));

        const Answers = View.make("Answers", { query: answers });

        const pipeline = Pipeline.make("Nested", {
          inboxes: [Requests],
          functions: [Leaf, ParentLive],
          views: [Answers],
          outboxes: [],
        });

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const waits: Fiber.Fiber<Exit.Exit<unknown, unknown>>[] = [];

          for (const [id, parent] of requests.entries()) {
            log.push(`request ${parent}`);

            const evaluation = yield* service
              .evaluate(Requests.insert([{ id, parent }]), { id: String(id), wait: false })
              .pipe(Effect.orDie);

            const wait = yield* evaluation.pipe(Effect.exit, Effect.forkChild);
            waits.push(wait);

            if (c.pick(3) === 0) {
              const read = yield* service.evaluate(answers).pipe(Effect.exit, Effect.forkChild);
              waits.push(read);
            }

            yield* Effect.sleep([0, 100, 1000, 3000, 5000][c.pick(5)]!);
          }

          const finished = yield* Fiber.joinAll(waits).pipe(Effect.timeoutOption("5 minutes"));

          if (Option.isNone(finished)) {
            return fail("Accepted work never finished");
          }

          for (const exit of finished.value) {
            if (Exit.isFailure(exit)) {
              fail(`An evaluation failed: ${String(exit.cause)}`);
            }
          }

          const snapshot = yield* service.snapshot(Answers);

          expect(multiset(snapshot.rows), report("Answers")).toEqual(
            multiset(
              requests.flatMap((parent, id) => {
                const text = parentValue(parent);
                return text === undefined ? [] : [{ id, text }];
              }),
            ),
          );

          const calls = yield* service.evaluate(
            Query.from(Parent.logicalCalls).select((r) => ({ parent: r.input, status: r.status })),
          );

          const { Indeterminate, Succeeded } = Parent.logicalCalls.schema.fields.status.cases;

          // Only parents that ended without an answer asked for this one.
          const abandoned = (parent: number) =>
            !requests.includes(parent) &&
            calls.every(
              (caller) =>
                !graph[caller.parent]!.flat().some(
                  (child) => target(caller.parent, child).parent === parent,
                ) || parentValue(caller.parent) === undefined,
            );

          for (const { parent, status } of calls) {
            if (Predicate.isTagged(status, "Queued")) {
              expect(abandoned(parent), report(`Parent ${parent} never ran`)).toBe(true);
              continue;
            }

            const value = parentValue(parent);

            expect(status, report(`Parent ${parent}`)).toEqual(
              value === undefined ? Indeterminate.make({}) : Succeeded.make({ value }),
            );
          }

          for (const [leaf, count] of started.entries()) {
            expect(count, report(`Leaf ${leaf} attempts`)).toBeLessThanOrEqual(maxAttempts);
          }

          sometimes(
            calls.some(({ parent }) => parentValue(parent) === undefined),
            "a parent inherited an indeterminate child",
          );

          sometimes(
            [...passes.values()].some((n) => n > 2),
            "a parent replayed more than once",
          );

          sometimes(
            calls.some(({ status }) => Predicate.isTagged(status, "Queued")),
            "a queued call was skipped once nothing needed it",
          );

          sometimes(calls.length > new Set(requests).size, "only another parent requested a call");
          return undefined;
        }).pipe(Effect.provide(engine(pipeline)));
      }).pipe(simulate(seed, strategy)),
    { timeout: 60_000, arbitrary: { runs: 100 } },
  );
}
