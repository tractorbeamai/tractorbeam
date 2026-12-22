import { DatabaseSync } from "node:sqlite";

import type { SchedStrategy } from "@anomaly/tear/host/effect";
import { expect, it } from "@effect/vitest";
import { Execution, Fn, Inbox, Outbox, Pipeline, Query, View } from "@tractorbeam/sdk";
import type { EngineError } from "@tractorbeam/sdk/PipelineEngine";
import { sometimes } from "@tractorbeam/testing/Sometimes";
import * as Arbitrary from "effect/Arbitrary";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { Choices } from "./internal/generatedQueries.ts";
import type { Engine } from "./internal/properties.ts";
import { apply, encode, multiset } from "./internal/rows.ts";
import { simulate } from "./internal/simulate.ts";

const between = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

// A fault fires at about one opportunity in `n`, and never at 0. Each run
// draws its own rates, so some runs have only one kind of fault.
const odds = Arbitrary.schema(Schema.Literals([0, 0, 0, 2, 4, 8]));

// A delivery needs two calls to succeed first, so refusals need better odds.
const refusals = Arbitrary.schema(Schema.Literals([0, 2, 2, 4]));

/**
 * What the documentation promises someone running a pipeline. Each promise is
 * a property of its own, so breaking one doesn't hide the others.
 */
const promises = {
  // ENGINE.md: "returns `void` after outstanding work through that input
  // finishes, including downstream calls and deliveries it unlocks".
  wait: "a finished insert has no unfinished work behind it",
  // docs/reference/pipeline.md, Errors: `evaluate` fails with `EngineError`.
  error: "a failed insert reports an EngineError",
  // docs/reference/outbox.md, `Retrying`: "Tractorbeam will retry
  // automatically". `Running`: "A write is in progress."
  progress: "a status that promises progress is followed by progress",
  // docs/reference/fn.md: "On the final attempt, a declared failure yields
  // `Failed`; a missing reply yields `Indeterminate`."
  outcome: "a finished call reports how its last attempt ended",
  // docs/reference/fn.md: "Handler defects and protocol errors stop the
  // affected calls". docs/reference/outbox.md: "Other outboxes and function
  // calls can proceed independently."
  answer: "an answer that a handler returned is recorded",
  // docs/recovery.md: "Reopen the same named pipeline [...] The engine
  // resumes pending work without a new insert."
  recovery: "reopening with working handlers finishes all accepted work",
  // ENGINE.md: "the same input facts and recorded function outcomes must
  // produce the same rows".
  rows: "views and deliveries agree with the recorded outcomes",
} as const;

type Promised = keyof typeof promises;

const Docs = Inbox.make("Docs", {
  schema: Schema.Struct({ id: Schema.Int, key: Schema.Int, at: Schema.Int, text: Schema.String }),
});

type Doc = typeof Docs.schema.Type;

const failure = Schema.Literals(["unreadable", "busy"]);
const Fetch = Fn.make("Fetch", { input: Schema.String, output: Schema.String, error: failure });

// One call per document, so two documents can yield the same text at
// different times. Some documents fetch their text through a shared child.
const Read = Fn.make("Read", {
  input: Docs.schema,
  output: Schema.String,
  error: failure,
});

const Embed = Fn.make("Embed", { input: Schema.String, output: Schema.String, error: failure });

const Texts = View.make("Texts", {
  query: Query.from(Docs).select((d) => ({
    id: d.id,
    key: d.key,
    at: d.at,
    text: Read.call(d),
  })),
});

const current = Query.from(Texts)
  .latestBy(
    (t) => t.key,
    (t) => t.at,
  )
  .select((t) => ({ id: t.id, vector: Embed.call(t.text) }));

const Current = View.make("Current", { query: current });

const unfinished = Predicate.or(
  Predicate.isTagged("Queued"),
  Predicate.or(
    Predicate.isTagged("Running"),
    Predicate.or(
      Predicate.isTagged("Suspended"),
      Predicate.or(Predicate.isTagged("Retrying"), Predicate.isTagged("Stopped")),
    ),
  ),
);

/**
 * Runs a document index the way an application would, against handlers that
 * fail in every way a handler can, across restarts that change the retry
 * budget. Then checks one promise using only the SDK's public results.
 */
export function suite<E, SE>(
  name: string,
  engine: Engine<SqlClient.SqlClient, E>,
  open: (filename: string) => Layer.Layer<SqlClient.SqlClient, SE>,
  strategy: SchedStrategy,
) {
  for (const promise of Object.keys(promises) as Promised[]) {
    it.effect.prop(
      `${name}: ${promises[promise]}`,
      {
        // Picks the next fiber at every yield, so a failure records the order.
        seed: between(0, 2 ** 31 - 1),
        docs: Arbitrary.array(
          Arbitrary.all({
            key: between(0, 1),
            text: Arbitrary.schema(Schema.Literals(["a", "b"])),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        // Orders the documents by revision, independently of arrival.
        revisions: Arbitrary.array(between(0, 99), { minLength: 6, maxLength: 6 }),
        cuts: Arbitrary.array(Arbitrary.schema(Schema.Boolean), { minLength: 6, maxLength: 6 }),
        // Drives the application, the handlers and the restarts. The default
        // size caps arrays at 30, which would run out before most deliveries.
        script: Arbitrary.array(between(0, 65535), { minLength: 60, maxLength: 200 }),
        lives: Arbitrary.array(between(1, 3), { minLength: 1, maxLength: 3 }),
        swarm: Arbitrary.all({
          declined: odds,
          refused: refusals,
          defect: odds,
          lost: odds,
          hung: odds,
          miscounted: odds,
        }),
      },
      ({ seed, docs, revisions, cuts, script, lives, swarm }) =>
        run({ seed, docs, revisions, cuts, script, lives, swarm }).pipe(simulate(seed, strategy)),
      { timeout: 60_000, arbitrary: { runs: 25 } },
    );

    type Input = {
      readonly seed: number;
      readonly docs: readonly { readonly key: number; readonly text: string }[];
      readonly revisions: readonly number[];
      readonly cuts: readonly boolean[];
      readonly script: readonly number[];
      readonly lives: readonly number[];
      readonly swarm: Record<
        "declined" | "refused" | "defect" | "lost" | "hung" | "miscounted",
        number
      >;
    };

    const run = ({ docs, revisions, cuts, script, lives, swarm }: Input) =>
      Effect.gen(function* () {
        const c = new Choices(script);
        const log: string[] = [];
        let broken: string | undefined;

        // Checks run in fibers that nothing joins, so the first broken promise
        // is kept with the history that led to it and reported at the end.
        const require = (checked: Promised, condition: boolean, message: () => string) => {
          if (checked === promise && !condition) {
            broken ??= `${message()}\n\nSimulation:\n${log.join("\n")}`;
          }
        };

        const filename = `file:promise-${SecureRandom.uuidV4Unsafe()}?mode=memory&cache=shared`;
        const disk = new DatabaseSync(filename);
        yield* Effect.addFinalizer(() => Effect.sync(() => disk.close()));

        // Revisions are unique, as `latestBy` requires.
        const ranked = docs
          .map((_, id) => id)
          .toSorted((a, b) => revisions[a]! - revisions[b]! || a - b);

        const facts: Doc[] = docs.map((doc, id) => ({ ...doc, id, at: ranked.indexOf(id) }));
        const batches: Doc[][] = [];

        for (const [index, doc] of facts.entries()) {
          if (index === 0 || cuts[index]) {
            batches.push([]);
          }

          batches.at(-1)!.push(doc);
        }

        // Physical calls whose handler returned a valid answer in this process.
        const answered = new Map<string, string>();
        let healed = false;
        let sent = 0;

        const seen = {
          declined: false,
          refused: false,
          defect: false,
          lost: false,
          hung: false,
          miscounted: false,
          waited: false,
          replaced: false,
          suspended: false,
          undeliverable: false,
          idle: false,
        };

        const chance = (fault: keyof typeof swarm) => {
          const n = swarm[fault];
          const fires = !healed && n > 0 && c.pick(n) === n - 1;
          seen[fault] ||= fires;
          return fires;
        };

        // Every way a handler can end, apart from returning its answer.
        const work = <A, Err, R>(label: string, answer: Effect.Effect<A, Err, R>) =>
          Effect.gen(function* () {
            const { physicalCallId } = yield* Execution;
            log.push(`    ${label} starts`);
            yield* Effect.sleep([0, 500, 3000][c.pick(3)]!);

            if (chance("defect")) {
              log.push(`    ${label} throws`);
              return yield* Effect.die(new Error("handler defect"));
            }

            if (chance("lost")) {
              log.push(`    ${label} loses its reply`);
              return yield* Effect.interrupt;
            }

            const value = yield* answer.pipe(
              Effect.tapError((error) =>
                Effect.sync(() => log.push(`    ${label} fails: ${error}`)),
              ),
            );

            log.push(`    ${label} finishes`);
            answered.set(physicalCallId, label);
            return value;
          });

        const decline = (fault: "declined" | "refused") =>
          Effect.suspend(() => (chance(fault) ? Effect.fail("busy" as const) : Effect.void));

        // Only functions have a timeout, so only they can outlive one.
        const hang = Effect.suspend(() => (chance("hung") ? Effect.never : Effect.void));

        const deploy = (maxAttempts: number) => {
          const options = {
            timeout: "5 seconds",
            retry: { maxAttempts, initialDelay: "10 seconds" },
          } as const;

          const Out = Outbox.make("Out", {
            query: current,
            retry: options.retry,
            to: ({ deliveryId }) => work(`deliver ${deliveryId.slice(0, 4)}`, decline("refused")),
          });

          const pipeline = Pipeline.make("Promises", {
            inboxes: [Docs],
            functions: [
              Fetch.toLayer({
                ...options,
                run: (text) =>
                  work(
                    `Fetch(${text})`,
                    Effect.andThen(hang, decline("declined")).pipe(Effect.as(text)),
                  ),
              }),
              Read.toLayer({
                ...options,
                run: ({ id, text }) =>
                  work(
                    `Read(${id})`,
                    Effect.andThen(hang, decline("declined")).pipe(
                      Effect.andThen(id % 3 === 2 ? Fetch(text) : Effect.succeed(text)),
                    ),
                  ),
              }),
              Embed.toLayer({
                ...options,
                batch: { maxSize: 3, maxWait: 0 },
                run: Effect.fnUntraced(function* (texts) {
                  const replies = yield* work(
                    `Embed(${texts.join(", ")})`,
                    Effect.map(hang, () =>
                      texts.map((text) =>
                        chance("declined")
                          ? Result.fail("busy" as const)
                          : Result.succeed(`<${text}>`),
                      ),
                    ),
                  );

                  const { physicalCallId } = yield* Execution;

                  if (chance("miscounted")) {
                    log.push("    Embed leaves out a result");
                    answered.delete(physicalCallId);
                    return replies.slice(1);
                  }

                  return replies;
                }),
              }),
            ],
            views: [Texts, Current],
            outboxes: [Out],
          });

          return { Out, pipeline };
        };

        type Deployment = ReturnType<typeof deploy>;
        type Service = Effect.Success<Deployment["pipeline"]>;

        const calls = (service: Service) =>
          Effect.gen(function* () {
            // Reads downstream calls first. A call that finishes in between
            // can then only make the check more lenient.
            const embeds = yield* service.evaluate(
              Query.from(Embed.logicalCalls).select((r) => ({
                id: r.logicalCallId,
                input: r.input,
                status: r.status,
              })),
            );

            const reads = yield* service.evaluate(
              Query.from(Read.logicalCalls).select((r) => ({
                id: r.logicalCallId,
                input: r.input,
                status: r.status,
              })),
            );

            const fetches = yield* service.evaluate(
              Query.from(Fetch.logicalCalls).select((r) => ({
                id: r.logicalCallId,
                input: r.input,
                status: r.status,
              })),
            );

            return { embeds, reads, fetches };
          });

        const deliveries = (service: Service, { Out }: Deployment) =>
          service.evaluate(
            Query.from(Out.deliveries).select((r) => ({
              id: r.deliveryId,
              changes: r.changes,
              attempt: r.attempt,
              status: r.status,
            })),
          );

        type Calls = Effect.Success<ReturnType<typeof calls>>;

        // The view rows that the recorded outcomes imply.
        const texts = ({ reads }: Calls) =>
          facts.flatMap((doc) => {
            const status = reads.find((r) => r.input.id === doc.id)?.status;
            return Predicate.isTagged(status, "Succeeded") ? [{ ...doc, text: status.value }] : [];
          });

        const latest = (observed: Calls) => {
          const rows = texts(observed);
          return rows.filter((a) => !rows.some((b) => b.key === a.key && b.at > a.at));
        };

        // After a wait, the latest text of each key that arrived in this
        // batch or an earlier one has its embedding and has been delivered.
        const checkWait = Effect.fnUntraced(function* (
          service: Service,
          deployment: Deployment,
          batch: number,
        ) {
          const delivered = yield* deliveries(service, deployment);
          const observed = yield* calls(service);
          const covered = new Set(batches.slice(0, batch + 1).flatMap((b) => b.map((d) => d.id)));
          const live = latest(observed).filter((row) => covered.has(row.id));
          seen.waited = true;
          seen.replaced ||= live.length < covered.size;

          for (const read of observed.reads) {
            require("wait", !covered.has(read.input.id) || !unfinished(read.status), () =>
              `Batch ${batch} finished while Read(${read.input.id}) was ${read.status._tag}`);
          }

          for (const row of live) {
            const status = observed.embeds.find((e) => e.input === row.text)?.status;

            require("wait", status !== undefined && !unfinished(status), () =>
              `Batch ${batch} finished while Embed(${row.text}) for document ${row.id} was ${status?._tag ?? "missing"}`);

            for (const delivery of delivered) {
              const carries = delivery.changes.some(
                (change) => Predicate.isTagged(change, "Insert") && change.row.id === row.id,
              );

              require("wait", !carries || Predicate.isTagged(delivery.status, "Succeeded"), () =>
                `Batch ${batch} finished while the delivery of document ${row.id} was ${delivery.status._tag}`);
            }
          }
        });

        const insert = Effect.fnUntraced(function* (
          service: Service,
          deployment: Deployment,
          batch: number,
        ) {
          log.push(`  insert batch ${batch}: ${encode(batches[batch])}`);

          const evaluation = yield* service.evaluate(Docs.insert(batches[batch]!), {
            id: `${batch}`,
            wait: false,
          });

          const wait = Effect.gen(function* () {
            const exit = yield* Effect.exit(evaluation);

            if (Exit.isSuccess(exit)) {
              log.push(`  batch ${batch} finished`);
              yield* checkWait(service, deployment, batch);
              return;
            }

            if (Cause.hasInterruptsOnly(exit.cause)) {
              return;
            }

            log.push(`  batch ${batch} failed`);
            const error = failed(exit.cause);

            require("error", error !== undefined, () =>
              `Batch ${batch} ended with ${String(exit.cause)}`);

            seen.undeliverable ||= Schema.is(Outbox.Undeliverable)(error?.cause);
          });

          yield* Effect.forkChild(wait);
        });

        const checkAnswers = Effect.fnUntraced(function* (service: Service, { Out }: Deployment) {
          const calls = yield* Effect.forEach(
            [Fetch, Read, Embed],
            ({ physicalCalls }) =>
              service.evaluate(
                Query.from(physicalCalls).select((r) => ({
                  id: r.physicalCallId,
                  status: r.status,
                })),
              ),
            { concurrency: 1 },
          );

          const writes = yield* service.evaluate(
            Query.from(Out.physicalCalls).select((r) => ({
              id: r.physicalCallId,
              status: r.status,
            })),
          );

          for (const { id, status } of [...calls.flat(), ...writes]) {
            const label = answered.get(id);

            require("answer", label === undefined || status === "completed", () =>
              `${label} finished, but its physical call is ${status}`);
          }
        });

        // Long after every retry was due, nothing that calls itself running
        // or retrying is left.
        const checkIdle = Effect.fnUntraced(function* (service: Service, deployment: Deployment) {
          log.push("  idle for 2 hours");
          yield* Effect.sleep("2 hours");
          seen.idle = true;
          yield* checkAnswers(service, deployment);
          const { embeds, reads, fetches } = yield* calls(service);

          const moving = Predicate.or(
            Predicate.isTagged("Running"),
            Predicate.isTagged("Retrying"),
          );

          for (const call of [...embeds, ...reads, ...fetches]) {
            require("progress", !moving(call.status), () =>
              `After 2 idle hours the call for ${encode(call.input)} is still ${call.status._tag}`);
          }

          for (const delivery of yield* deliveries(service, deployment)) {
            require("progress", !moving(delivery.status), () =>
              `After 2 idle hours a delivery is still ${encode(delivery.status)} at attempt ${delivery.attempt}`);
          }
        });

        const checkOutcomes = Effect.fnUntraced(function* (service: Service) {
          const observed = yield* calls(service);

          for (const [fn, logical] of [
            [Fetch, observed.fetches],
            [Read, observed.reads],
            [Embed, observed.embeds],
          ] as const) {
            const attempts = yield* service.evaluate(
              Query.from(fn.physicalCalls)
                .unnest((p) => ({ call: p.calls }))
                .select((p) => ({
                  id: p.call.logicalCallId,
                  attempt: p.call.attempt,
                  result: p.call.result,
                })),
            );

            for (const { id, input, status } of logical) {
              const own = attempts.filter((a) => a.id === id);
              const last = Math.max(0, ...own.map((a) => a.attempt));

              // A suspended reply has no result and shares its attempt number
              // with the reply that follows it.
              const reply = own.flatMap((a) =>
                a.attempt === last && Option.isSome(a.result) ? [a.result.value] : [],
              )[0];

              const reported = reply?._tag ?? "no reply";

              const implied = {
                Success: "Succeeded",
                Failure: "Failed",
                "no reply": "Indeterminate",
              };

              require("outcome", unfinished(status) || status._tag === implied[reported], () =>
                `${fn.id}(${encode(input)}) is ${status._tag}, but attempt ${last} ended with ${reply === undefined ? reported : encode(reply)}`);
            }
          }
        });

        const checkRows = Effect.fnUntraced(function* (service: Service, deployment: Deployment) {
          const observed = yield* calls(service);

          const expected = latest(observed).flatMap(({ id, text }) => {
            const status = observed.embeds.find((e) => e.input === text)?.status;
            return Predicate.isTagged(status, "Succeeded") ? [{ id, vector: status.value }] : [];
          });

          const { rows } = yield* service.snapshot(Current);

          require("rows", encode(multiset(rows)) === encode(multiset(expected)), () =>
            `The view has ${encode(rows)}. The recorded outcomes imply ${encode(expected)}`);

          const queue = yield* deliveries(service, deployment);
          const changes = queue.flatMap((d) => d.changes);
          const inserted = changes.filter((change) => Predicate.isTagged(change, "Insert"));
          const removed = changes.filter((change) => Predicate.isTagged(change, "Remove"));

          // Insertions first: the relation doesn't promise delivery order.
          const net = apply<{ id: number; vector: string }>([], [...inserted, ...removed]);

          require("rows", encode(multiset(net)) === encode(multiset(rows)), () =>
            `Deliveries add up to ${encode(net)}. The view has ${encode(rows)}`);
        });

        const live = <A, Err>(
          maxAttempts: number,
          body: (service: Service, deployment: Deployment) => Effect.Effect<A, Err>,
        ) => {
          const deployment = deploy(maxAttempts);
          answered.clear();

          return Effect.gen(function* () {
            const service = yield* deployment.pipeline;
            return yield* body(service, deployment);
          }).pipe(Effect.provide(engine(deployment.pipeline).pipe(Layer.provide(open(filename)))));
        };

        // Closing the layer interrupts whatever is running, as a deploy does.
        for (const [index, maxAttempts] of lives.entries()) {
          log.push(`open ${index} with maxAttempts ${maxAttempts}`);

          yield* live(maxAttempts, (service, deployment) =>
            Effect.gen(function* () {
              for (let restart = false; !restart && !c.done;) {
                switch (c.pick(5)) {
                  case 0:
                  case 1:
                    if (sent < batches.length) {
                      yield* insert(service, deployment, sent++);
                    }

                    break;
                  case 2:
                    yield* Effect.sleep([10, 500, 2000, 10_000][c.pick(4)]!);
                    break;
                  case 3:
                    yield* checkIdle(service, deployment);
                    break;
                  default:
                    restart = index < lives.length - 1;
                }
              }

              yield* checkOutcomes(service);
            }).pipe(Effect.scoped),
          );
        }

        // Every handler now works, with attempts to spare.
        healed = true;
        log.push("open with working handlers");

        yield* live(10, (service, deployment) =>
          Effect.gen(function* () {
            for (const batch of batches.keys()) {
              yield* insert(service, deployment, batch);
            }

            yield* checkIdle(service, deployment);
            const observed = yield* calls(service);
            const { embeds, reads, fetches } = observed;
            const wanted = new Set(latest(observed).map(({ text }) => text));

            // A queued embedding never starts once newer documents replace its text.
            const needed = embeds.filter(
              ({ input, status }) => !Predicate.isTagged(status, "Queued") || wanted.has(input),
            );

            for (const call of [...needed, ...reads, ...fetches]) {
              require("recovery", !unfinished(call.status), () =>
                `The call for ${encode(call.input)} is ${call.status._tag}`);
            }

            // A delivery that ran out of attempts holds back the later ones.
            const queue = yield* deliveries(service, deployment);

            const exhausted = Predicate.or(
              Predicate.isTagged("Failed"),
              Predicate.isTagged("Indeterminate"),
            );

            if (!queue.some((d) => exhausted(d.status))) {
              for (const { status } of queue) {
                require("recovery", !unfinished(status), () => `A delivery is ${status._tag}`);
              }
            }

            yield* checkOutcomes(service);
            yield* checkRows(service, deployment);

            const rows = yield* service.evaluate(
              Query.from(Read.dependencies).select((r) => ({ id: r.parentLogicalCallId })),
            );

            seen.suspended = rows.length > 0;
          }).pipe(Effect.scoped),
        );

        if (broken !== undefined) {
          expect.fail(broken);
        }

        for (const [state, held] of Object.entries(seen)) {
          sometimes(held, state);
        }
      });
  }
}

function failed(cause: Cause.Cause<EngineError>) {
  const [reason] = cause.reasons;

  return cause.reasons.length === 1 && Cause.isFailReason(reason!) ? reason.error : undefined;
}
