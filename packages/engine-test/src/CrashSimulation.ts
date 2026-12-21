import { DatabaseSync } from "node:sqlite";

import { effectRuntime, type SchedStrategy, SplitMix64 } from "@anomaly/tear/host/effect";
import { expect, it } from "@effect/vitest";
import { Fn, Outbox, Pipeline, Query, View } from "@tractorbeam/sdk";
import type { Change } from "@tractorbeam/sdk/Query";
import { sometimes } from "@tractorbeam/testing/Sometimes";
import * as Arbitrary from "effect/Arbitrary";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import {
  Choices,
  choices,
  Double,
  generate,
  L,
  normalize,
  R,
  rows,
  sqlite,
} from "./internal/generatedQueries.ts";
import type { Engine } from "./internal/properties.ts";
import { apply, encode, multiset } from "./internal/rows.ts";

const between = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

// Each crash can cost a running call or delivery one attempt, and handlers
// fail at most `faults` times per input, so every call can still succeed.
const maxCrashes = 4;
const faults = 2;
const maxAttempts = 1 + maxCrashes + faults;

// A fault fires at about one opportunity in `n`, and never at 0. Swarm testing
// draws a separate rate for each fault per run, so one run crashes at nearly
// every commit while another never loses a reply or stays offline.
const odds = Arbitrary.schema(Schema.Literals([0, 2, 4, 8, 16, 64]));

// Once faults stop, the engine has this long to finish everything accepted.
// Retry delays dominate it: attempts that faults consumed can leave a call
// and then its delivery each waiting up to 32 seconds.
const convergence = "2 minutes";

const Score = Fn.make("Score", {
  input: Schema.Int,
  output: Schema.Int,
  error: Schema.Literal("busy"),
});

// One process: its storage connection and the workers inside it.
// `healed` means every fault has stopped.
type Life = { readonly index: number; started: boolean; crashed: boolean; healed: boolean };

/**
 * Runs an application against an engine whose process crashes at generated
 * points: just before or just after any commit, or between commits while
 * calls and deliveries are in flight. Each restart opens the same database
 * file. When the script runs out, every fault stops in whichever process is
 * running, and that process must finish all accepted work within
 * `convergence`. The application follows the documented recovery protocol,
 * resending each batch under its ID, then checks what it can observe through
 * the SDK.
 */
export function suite<E, SE>(
  name: string,
  engine: Engine<SqlClient.SqlClient, E>,
  open: (filename: string) => Layer.Layer<SqlClient.SqlClient, SE>,
  strategy: SchedStrategy,
) {
  it.effect.prop(
    `${name}: crashes at any commit lose no accepted input, outcome or delivery`,
    {
      // Picks the next fiber at every yield, so a failure records the order.
      seed: between(0, 2 ** 31 - 1),
      query: choices,
      // Enough rows for several batches, shared calls and many deliveries.
      left: rows.left({ minLength: 4, maxLength: 16 }),
      right: rows.right({ minLength: 1, maxLength: 6 }),
      cuts: Arbitrary.array(Arbitrary.schema(Schema.Boolean), { minLength: 16, maxLength: 16 }),
      // Drives the application, the handlers and the crash at each commit.
      script: Arbitrary.array(between(0, 65535), { minLength: 300, maxLength: 1000 }),
      crashes: between(0, maxCrashes),
      swarm: Arbitrary.all({
        beforeCommit: odds,
        afterCommit: odds,
        afterCall: odds,
        betweenCommits: odds,
        declined: odds,
        offline: odds,
        unacknowledged: odds,
      }),
    },
    ({ seed, query, left, right, cuts, script, crashes: budget, swarm }) =>
      Effect.gen(function* () {
        const c = new Choices(script);
        const generated = generate(query);
        const log: string[] = [];

        const report = (message: string) =>
          `${message}\n\n${generated.text}\n\n${generated.sql}\n\nSimulation:\n${log.join("\n")}`;

        const fail = (message: string) => expect.fail(report(message));

        // An in-memory database outlives each process's connection while
        // this one stays open. Closing a connection discards its open
        // transaction, as a crash would.
        const filename = `file:crash-${SecureRandom.uuidV4Unsafe()}?mode=memory&cache=shared`;
        const disk = new DatabaseSync(filename);
        yield* Effect.addFinalizer(() => Effect.sync(() => disk.close()));

        let life: Life = { index: 0, started: false, crashed: false, healed: false };

        const stats = {
          before: 0,
          after: 0,
          kills: 0,
          finished: 0,
          startup: false,
          inFlight: false,
          healedRunning: false,
          healedRestarted: false,
        };

        const crashes = () => stats.before + stats.after + stats.kills + stats.finished;

        // Consumes a choice only while the fault can still fire. An exhausted
        // script picks 0, which never fires.
        const chance = (n: number) => !life.healed && n > 0 && c.pick(n) === n - 1;
        const due = (n: number) => crashes() < budget && chance(n);

        const crash = (how: string) => {
          life.crashed = true;
          const running = [...inFlight];
          stats.inFlight ||= running.length > 0;
          stats.startup ||= !life.started;
          log.push(`  crash ${how}${running.length ? ` while running ${running.join(", ")}` : ""}`);
        };

        // Handlers run inside the process. A crash stops them where they
        // are: work that has not finished has no external effect.
        const inFlight = new Set<string>();
        const successes = new Map<string, number>();
        const declined = new Map<number, number>();

        const invoke = <A, Err>(label: string, effect: Effect.Effect<A, Err>) =>
          Effect.gen(function* () {
            if (life.crashed) {
              return yield* Effect.interrupt;
            }

            if (inFlight.has(label)) {
              fail(`${label} started while the same call was running in life ${life.index}`);
            }

            inFlight.add(label);
            yield* Effect.sleep([0, 500, 1000, 5000][c.pick(4)]!);

            if (life.crashed) {
              return yield* Effect.interrupt;
            }

            const value = yield* effect;
            inFlight.delete(label);

            // The work finished, but the process dies before the engine
            // records the answer.
            if (due(swarm.afterCall)) {
              stats.finished++;
              crash(`after ${label} finished`);
            }

            return value;
          }).pipe(Effect.ensuring(Effect.sync(() => inFlight.delete(label))));

        const succeeded = (label: string) => successes.set(label, (successes.get(label) ?? 0) + 1);

        const DoubleLive = Double.toLayer({
          retry: { maxAttempts },
          run: (x) =>
            invoke(
              `Double(${x})`,
              Effect.sync(() => {
                succeeded(`Double(${x})`);
                return x * 2;
              }),
            ),
        });

        const ScoreLive = Score.toLayer({
          retry: { maxAttempts, initialDelay: "1 second" },
          batch: { maxSize: 3, maxWait: "1 second" },
          run: (inputs) =>
            invoke(
              `Score(${inputs.join(", ")})`,
              Effect.sync(() =>
                inputs.map((v) => {
                  const failures = declined.get(v) ?? 0;

                  if (failures < faults && chance(swarm.declined)) {
                    declined.set(v, failures + 1);
                    return Result.fail("busy" as const);
                  }

                  succeeded(`Score(${v})`);
                  return Result.succeed(v * 10);
                }),
              ),
            ),
        });

        // The destination applies each delivery ID once, in one transaction
        // with the ID, as the recovery guide recommends.
        const applied = new Map<string, { changes: readonly Change<unknown>[]; life: number }>();
        const order: string[] = [];
        const refused = new Map<string, number>();
        let redelivered = false;

        const Out = Outbox.make("Out", {
          query: generated.query,
          to: ({ deliveryId, changes }) =>
            invoke(
              `deliver ${deliveryId.slice(0, 8)}`,
              Effect.suspend(() => {
                const fault = (n: number) => {
                  const count = refused.get(deliveryId) ?? 0;
                  const fires = count < faults && chance(n);

                  if (fires) {
                    refused.set(deliveryId, count + 1);
                  }

                  return fires;
                };

                if (fault(swarm.offline)) {
                  return Effect.fail("offline");
                }

                const first = applied.get(deliveryId);

                if (first === undefined) {
                  applied.set(deliveryId, { changes, life: life.index });
                  order.push(deliveryId);
                } else {
                  expect(encode(changes), report("A retried delivery changed its payload")).toBe(
                    encode(first.changes),
                  );

                  redelivered ||= first.life < life.index;
                }

                if (fault(swarm.unacknowledged)) {
                  return Effect.fail("acknowledgment lost");
                }

                return Effect.void;
              }),
            ),
        });

        const Output = View.make("Output", { query: generated.query });

        const Scores = View.make("Scores", {
          query: Query.from(L).select((r) => ({ id: r.id, score: Score.call(r.v) })),
        });

        const pipeline = Pipeline.make("Simulation", {
          inboxes: [L, R],
          functions: [DoubleLive, ScoreLive],
          views: [Output, Scores],
          outboxes: [Out],
        });

        const groups: (typeof left)[] = [];

        for (const [index, row] of left.entries()) {
          if (index === 0 || cuts[index]) {
            groups.push([]);
          }

          groups.at(-1)!.push(row);
        }

        const batches = [
          { id: "right", insert: R.insert(right) },
          ...groups.map((group, i) => ({ id: `left-${i}`, insert: L.insert(group) })),
        ];

        // What the application was told, across every life.
        const evaluations = new Map<string, string>();
        const sent = new Set<string>();
        const snapshots: { cursor: string; rows: readonly unknown[]; life: number }[] = [];
        let confirmed = false;

        // Storage dies with the process. A crash just before COMMIT rolls the
        // transaction back. A crash just after loses only the reply. Either
        // way no later write from this process reaches the file.
        const storage = (current: Life) =>
          Layer.effect(
            SqlClient.SqlClient,
            Effect.map(SqlClient.SqlClient, (sql) => {
              let commits = 0;

              const lost = Effect.fail(
                SqlError.SqlError.make({
                  reason: SqlError.ConnectionError.make({
                    cause: undefined,
                    message: "The process crashed",
                  }),
                }),
              );

              const withTransaction = <A, Err, Req>(body: Effect.Effect<A, Err, Req>) =>
                Effect.suspend(() => {
                  if (current.crashed) {
                    return lost;
                  }

                  let after = false;

                  return sql
                    .withTransaction(
                      Effect.flatMap(body, (value) =>
                        Effect.suspend(() => {
                          if (due(swarm.beforeCommit)) {
                            stats.before++;
                            crash(`before commit ${commits}`);
                            return lost;
                          }

                          after = due(swarm.afterCommit);
                          return Effect.succeed(value);
                        }),
                      ),
                    )
                    .pipe(
                      Effect.flatMap((value) => {
                        commits++;

                        if (after) {
                          stats.after++;
                          crash(`after commit ${commits - 1}`);
                          return lost;
                        }

                        return Effect.succeed(value);
                      }),
                    );
                });

              return new Proxy(sql, {
                get: (target, key, receiver) =>
                  key === "withTransaction" ? withTransaction : Reflect.get(target, key, receiver),
              });
            }),
          ).pipe(Layer.provide(open(filename)));

        const run = (current: Life) =>
          Effect.gen(function* () {
            const service = yield* pipeline;
            current.started = true;
            const waits: Fiber.Fiber<void>[] = [];

            // An error is a finding unless the process is gone.
            const attempt = <A, Err>(effect: Effect.Effect<A, Err>) =>
              Effect.gen(function* () {
                const exit = yield* Effect.exit(effect);

                if (Exit.isFailure(exit) && !current.crashed) {
                  fail(`Life ${current.index} failed: ${String(exit.cause)}`);
                }

                return exit;
              });

            const insert = (batch: (typeof batches)[number]) =>
              Effect.gen(function* () {
                log.push(`  insert ${batch.id}`);
                sent.add(batch.id);

                const evaluation = yield* service.evaluate(batch.insert, {
                  id: batch.id,
                  wait: false,
                });

                const known = evaluations.get(batch.id);

                if (known !== undefined && known !== evaluation.id) {
                  fail(`${batch.id} was accepted as ${known}, then as ${evaluation.id}`);
                }

                confirmed ||= known !== undefined;
                evaluations.set(batch.id, evaluation.id);

                const wait = Effect.exit(evaluation).pipe(
                  Effect.flatMap((exit) =>
                    Exit.isFailure(exit) && !current.crashed
                      ? Effect.sync(() => fail(`Waiting for ${batch.id}: ${String(exit.cause)}`))
                      : Effect.void,
                  ),
                );

                const fiber = yield* Effect.forkChild(wait);
                waits.push(fiber);
              });

            let actions = 0;

            for (; !current.healed && !c.done && !current.crashed; actions++) {
              const action = c.pick(8);

              if (action <= 1) {
                const next = batches.find((b) => !sent.has(b.id)) ?? c.item(batches);
                yield* attempt(insert(next));
              } else if (action === 2 && sent.size) {
                yield* attempt(insert(c.item(batches.filter((b) => sent.has(b.id)))));
              } else if (action === 3) {
                const exit = yield* attempt(service.snapshot(Output));

                if (Exit.isSuccess(exit)) {
                  snapshots.push({ ...exit.value, life: current.index });
                }
              } else if (action === 4 && due(swarm.betweenCommits)) {
                stats.kills++;
                crash("between commits");
              } else {
                const ms = [10, 500, 1000, 5000][c.pick(4)]!;
                log.push(`  wait ${ms}ms`);
                yield* Effect.sleep(ms);
              }
            }

            if (current.crashed) {
              return false;
            }

            // Every fault stops, possibly in the middle of retries and
            // recovery. Resending every batch then waits for all accepted work.
            current.healed = true;
            stats.healedRunning ||= crashes() > 0 && actions > 0;
            stats.healedRestarted ||= crashes() > 0 && actions === 0;

            log.push(`  faults stop`);

            for (const batch of batches) {
              yield* attempt(insert(batch));
            }

            const finished = yield* Fiber.joinAll(waits).pipe(Effect.timeoutOption(convergence));

            if (Option.isNone(finished)) {
              fail(`Accepted work was still waiting ${convergence} after the faults stopped`);
            }

            return true;
          });

        for (let finished = false; !finished;) {
          const current: Life = {
            index: life.index + 1,
            started: false,
            crashed: false,
            // A process that starts after the last crash the budget allows
            // may heal at once. Otherwise faults stop when the script runs out.
            healed: budget > 0 && crashes() >= budget && c.pick(2) === 0,
          };

          life = current;
          log.push(`life ${current.index}`);

          const exit = yield* run(current).pipe(
            Effect.provide(engine(pipeline).pipe(Layer.provide(storage(current)))),
            Effect.exit,
          );

          if (Exit.isFailure(exit) && !current.crashed) {
            fail(`Life ${current.index} failed to start: ${String(exit.cause)}`);
          }

          finished = Exit.isSuccess(exit) && exit.value;
        }

        // Read the results through a new process, so the checks see only
        // what storage retained.
        const final: Life = { index: life.index + 1, started: false, crashed: false, healed: true };
        life = final;
        let resumed = false;

        const observed = yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const output = yield* service.snapshot(Output);
          const scores = yield* service.snapshot(Scores);

          // A cursor from any earlier life still resumes to the latest rows.
          for (const start of snapshots) {
            if (start.cursor === output.cursor) {
              continue;
            }

            const frames = yield* service.subscribe(Output, start.cursor).pipe(
              Stream.takeUntil((frame) => frame.cursor === output.cursor),
              Stream.runCollect,
            );

            resumed = true;

            const rebuilt = frames.reduce(
              (current, frame) => apply(current, frame.changes),
              start.rows,
            );

            expect(multiset(rebuilt), report(`Resuming a cursor from life ${start.life}`)).toEqual(
              multiset(output.rows),
            );
          }

          const scoreCalls = yield* service.evaluate(
            Query.from(Score.logicalCalls).select((r) => ({ key: r.memoKey, status: r.status })),
          );

          const doubleCalls = yield* service.evaluate(
            Query.from(Double.logicalCalls).select((r) => ({ key: r.memoKey, status: r.status })),
          );

          const deliveries = yield* service.evaluate(
            Query.from(Out.deliveries).select((r) => ({ id: r.deliveryId, status: r.status })),
          );

          return { output, scores, scoreCalls, doubleCalls, deliveries };
        }).pipe(Effect.provide(engine(pipeline).pipe(Layer.provide(storage(final)))));

        // Every accepted batch counts once, whatever crashed along the way.
        const expected = normalize(sqlite(generated.sql, left, right), generated.columns);

        expect(
          normalize(observed.output.rows as never, generated.columns),
          report("Output after recovery"),
        ).toEqual(expected);

        expect(multiset(observed.scores.rows), report("Scores after recovery")).toEqual(
          multiset(left.map((r) => ({ id: r.id, score: r.v * 10 }))),
        );

        // One logical call per key survives any number of crashes.
        for (const [fn, calls] of [
          ["Score", observed.scoreCalls],
          ["Double", observed.doubleCalls],
        ] as const) {
          const keys = calls.map((call) => call.key);

          expect(new Set(keys).size, report(`${fn} recorded two calls for one key`)).toBe(
            keys.length,
          );

          for (const call of calls) {
            expect(call.status._tag, report(`${fn} call ${call.key}`)).toBe("Succeeded");
          }
        }

        expect(observed.scoreCalls, report("One Score call per distinct input")).toHaveLength(
          new Set(left.map((r) => r.v)).size,
        );

        // An answer runs again only when a crash lost it before its commit.
        for (const [label, count] of successes) {
          if (count > 1 + crashes()) {
            fail(`${label} succeeded ${count} times across ${crashes()} crashes`);
          }
        }

        // Applying each delivery ID once, in order, rebuilds the output.
        for (const delivery of observed.deliveries) {
          expect(delivery.status._tag, report(`Delivery ${delivery.id}`)).toBe("Succeeded");
        }

        expect(
          order.toSorted(),
          report("The destination received exactly the recorded deliveries"),
        ).toEqual(observed.deliveries.map((d) => d.id).toSorted());

        const delivered = apply(
          [],
          order.flatMap((id) => applied.get(id)!.changes),
        );

        expect(multiset(delivered), report("Deliveries applied once each")).toEqual(
          multiset(observed.output.rows),
        );

        sometimes(stats.before > 0, "a crash rolled back a commit");
        sometimes(stats.after > 0, "a crash lost the reply to a durable commit");
        sometimes(stats.kills > 0, "a crash stopped the process between commits");

        sometimes(
          stats.finished > 0,
          "a crash followed a finished call before the engine recorded it",
        );

        sometimes(stats.inFlight, "a crash stopped a running call or delivery");
        sometimes(stats.startup, "a crash interrupted recovery during startup");
        sometimes(crashes() >= 3, "one run survived three crashes");
        sometimes(redelivered, "a destination received a delivery again after a restart");

        sometimes(
          [...successes.values()].some((n) => n > 1),
          "a function ran again after a crash lost its answer",
        );

        sometimes(
          stats.healedRunning,
          "faults stopped in a process that kept running after a crash",
        );

        sometimes(stats.healedRestarted, "faults stopped just after a restart");
        sometimes(declined.size > 0, "a declared failure was retried");
        sometimes(confirmed, "a resent batch returned its original evaluation");
        sometimes(resumed, "a cursor from an earlier life resumed");
      }).pipe(simulate(seed, strategy)),
    // The rarest states above occur in about one run in ten, so 100 runs
    // miss one with a chance of about 1 in 40,000.
    { timeout: 60_000, arbitrary: { runs: 100 } },
  );
}

// Runs a simulation on tear's Effect runtime. At every yield it picks the next
// fiber from `seed` with `strategy`, and fibers yield every 16 operations. When
// every fiber waits, time jumps to the next timer, so the simulation passes
// time with `Effect.sleep` and never has to guess how long the engine needs.
// UUIDs, `Date.now` and `Math.random` come from the seed too.
function simulate(seed: number, strategy: SchedStrategy) {
  return <E>(simulation: Effect.Effect<void, E, Scope.Scope>) =>
    Effect.gen(function* () {
      const rt = yield* Effect.acquireRelease(
        Effect.sync(() => effectRuntime({ strategy, seedWallClockAndCrypto: true })),
        (runtime) => Effect.sync(() => runtime.teardown()),
      );

      rt.attachTrial({ trialSeed: BigInt(seed) });
      const picker = rt.schedController().createExplorationStepPicker(new SplitMix64(BigInt(seed)));
      let exit: Exit.Exit<void, E> | undefined;

      void rt
        .runEffect(simulation.pipe(Effect.scoped, Effect.exit, Effect.provide(rt.layer)))
        .then((result) => {
          exit = result;
        });

      // The simulation's fiber sets `exit` from a callback.
      for (;;) {
        if (exit !== undefined) {
          return yield* exit;
        }

        const next = rt.nextTimerNs();

        if (rt.pendingWork().runnableTasks > 0) {
          yield* Effect.promise(() => rt.settleStep(picker));
        } else if (next !== null) {
          yield* Effect.promise(() => rt.drain(next));
        } else {
          // A fiber waiting on a promise resumes once microtasks run.
          yield* Effect.promise(() => rt.settleStep(picker));

          if (exit === undefined && rt.pendingWork().runnableTasks === 0) {
            return yield* Effect.die(
              new Error("Every fiber waits on something that never happens"),
            );
          }
        }
      }
    });
}
