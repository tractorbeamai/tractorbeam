import { expect, it } from "@effect/vitest";
import {
  and,
  Fn,
  gt,
  Inbox,
  isNotNull,
  isNull,
  or,
  Outbox,
  Pipeline,
  Query,
  View,
} from "@tractorbeam/sdk";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { Choices } from "./internal/generatedQueries.ts";
import type { Engine } from "./internal/properties.ts";

// Storage may turn -0 into 0, which SQL also treats as equal.
const Count = Schema.Literals([1, 2, 3]);

class Money extends Schema.Class<Money, { readonly brand: unique symbol }>("Money")({
  cents: Count,
}) {}
class Busy extends Schema.TaggedError<Busy>()("Busy", { reason: Schema.String }) {}

// Column types an application can declare. The first group is what
// docs/reference/inbox.md lists.
const columns = {
  string: Schema.String,
  number: Count,
  boolean: Schema.Boolean,
  bigint: Schema.BigInt,
  bytes: Schema.Uint8Array,
  nullable: Schema.NullOr(Schema.String),
  array: Count.pipe(Schema.NullOr, Schema.Array),
  struct: Schema.Struct({ a: Count, b: Schema.NullOr(Schema.String) }),
  option: Schema.Option(Count),
  result: Schema.Result(Count, Schema.String),
  utc: Schema.DateTimeUtc,
  undefined: Schema.UndefinedOr(Schema.String),
  "nested optional": Schema.Struct({ a: Schema.optionalKey(Count) }),
  date: Schema.Date,
  class: Money,
  "tagged error": Busy,
};

type Value = (typeof columns)[keyof typeof columns]["Type"];

export function suite<E>(name: string, engine: Engine<never, E>) {
  for (const [kind, schema] of Object.entries(columns) as [string, Schema.Codec<Value>][]) {
    for (const source of ["inbox", "output", "error"] as const) {
      // An engine may refuse a value when it arrives. Once it accepts one, a
      // query, a view and an outbox must all give back the same value.
      it.effect.prop(
        `${name}: ${kind} from ${source === "inbox" ? "an inbox" : `a function's ${source}`} reads the same everywhere`,
        { values: Arbitrary.array(Arbitrary.schema(schema), { minLength: 1, maxLength: 4 }) },
        ({ values }) =>
          Effect.gen(function* () {
            const Given = Inbox.make("Given", {
              schema: Schema.Struct({ id: Schema.Int, value: schema }),
            });

            const Ids = Inbox.make("Ids", { schema: Schema.Struct({ id: Schema.Int }) });

            const Make = Fn.make("Make", {
              input: Schema.Int,
              output: schema,
              error: schema,
              run: (id) =>
                source === "output" ? Effect.succeed(values[id]) : Effect.fail(values[id]),
            });

            const made = Query.from(Ids).select((r) => ({ id: r.id, value: Make.call(r.id) }));

            const query = {
              inbox: Query.from(Given).select((r) => ({ id: r.id, value: r.value })),
              output: made,
              error: Query.from(Make.logicalCalls)
                .where((r) => Query.eq(r.status._tag, "Failed"))
                .select((r) => ({ id: r.input, value: r.status.error })),
            }[source];

            const delivered: unknown[] = [];
            const Result = View.make("Result", { query });

            const pipeline = Pipeline.make("Values", {
              inboxes: [Given, Ids],
              functions: [Make],
              views: source === "error" ? [View.make("Demand", { query: made }), Result] : [Result],
              outboxes: [
                Outbox.make("Out", {
                  query,
                  retry: { maxAttempts: 1 },
                  to: ({ changes }) =>
                    Effect.sync(() => delivered.push(...changes.map((change) => change.row))),
                }),
              ],
            });

            yield* Effect.gen(function* () {
              const service = yield* pipeline;
              const rows = values.map((value, id) => ({ id, value }));

              const accepted = yield* Effect.exit(
                service.evaluate(source === "inbox" ? Given.insert(rows) : Ids.insert(rows), {
                  id: "1",
                }),
              );

              if (source === "inbox" && Exit.isFailure(accepted)) {
                return;
              }

              expect(accepted, "the insert").toEqual(Exit.void);
              const evaluated = yield* service.evaluate(query);
              const published = yield* service.snapshot(Result);
              expect(byId(evaluated), "evaluate").toEqual(rows);
              expect(byId(published.rows), "snapshot").toEqual(rows);
              expect(byId(delivered), "outbox").toEqual(rows);
            }).pipe(Effect.provide(engine(pipeline)));
          }),
        // The timeout covers all 20 pipeline startups, calls and deliveries.
        15_000,
      );
    }
  }

  // `and`: "All arguments are true". `or`: "At least one argument is true".
  // A failed call is neither true nor false, so it decides neither alone.
  it.effect.prop(
    `${name}: and/or keep a row whenever their arguments prove it, in any order`,
    {
      rows: Arbitrary.array(
        Arbitrary.all({
          n: Arbitrary.schema(Schema.Literals([0, 1, 2]).pipe(Schema.NullOr)),
          check: Arbitrary.schema(Schema.Literals(["true", "false", "failed"])),
        }),
        { minLength: 1, maxLength: 6 },
      ),
      shape: Arbitrary.array(
        Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))),
        {
          maxLength: 24,
        },
      ),
    },
    ({ rows, shape }) =>
      Effect.gen(function* () {
        const Rows = Inbox.make("Rows", {
          schema: Schema.Struct({ id: Schema.Int, n: Schema.NullOr(Schema.Int) }),
        });

        const Check = Fn.make("Check", {
          input: Schema.Int,
          output: Schema.Boolean,
          error: Schema.String,
          run: (id) =>
            rows[id]!.check === "failed"
              ? Effect.fail("no")
              : Effect.succeed(rows[id]!.check === "true"),
        });

        type Row = { readonly id: number; readonly n: number | null; readonly check: string };
        type Columns = Parameters<Parameters<ReturnType<typeof scan>["where"]>[0]>[0];

        type Test = {
          readonly text: string;
          readonly build: (r: Columns) => Query.Expression<boolean, "Rows">;
          // `undefined` is a call without an answer.
          readonly holds: (r: Row) => boolean | undefined;
        };

        const scan = () => Query.from(Rows);
        const c = new Choices(shape);

        const leaves: readonly Test[] = [
          {
            text: "Check(id)",
            build: (r) => Check.call(r.id),
            holds: (r) => ({ true: true, false: false })[r.check],
          },
          { text: "isNull(n)", build: (r) => isNull(r.n), holds: (r) => r.n === null },
          { text: "isNotNull(n)", build: (r) => isNotNull(r.n), holds: (r) => r.n !== null },
          { text: "id > 1", build: (r) => gt(r.id, 1), holds: (r) => r.id > 1 },
        ];

        const test = (depth: number): Test => {
          if (depth === 0 || c.pick(3) === 0) {
            return c.item(leaves);
          }

          const all = c.pick(2) === 0;
          const a = test(depth - 1);
          const b = test(depth - 1);
          return {
            text: `${all ? "and" : "or"}(${a.text}, ${b.text})`,
            build: (r) => (all ? and(a.build(r), b.build(r)) : or(a.build(r), b.build(r))),
            holds: (r) => {
              const sides = [a.holds(r), b.holds(r)];

              if (sides.includes(!all)) {
                return !all;
              }

              return sides.includes(undefined) ? undefined : all;
            },
          };
        };

        const { text, build, holds } = test(3);

        const pipeline = Pipeline.make("Logic", {
          inboxes: [Rows],
          functions: [Check],
          outboxes: [],
        });

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const facts = rows.map((row, id) => ({ ...row, id }));
          yield* service.evaluate(Rows.insert(facts.map(({ id, n }) => ({ id, n }))), { id: "1" });

          const kept = yield* service.evaluate(
            scan()
              .where(build)
              .select((r) => ({ id: r.id })),
          );

          expect(byId(kept), text).toEqual(
            facts.filter((row) => holds(row) === true).map(({ id }) => ({ id })),
          );
        }).pipe(Effect.provide(engine(pipeline)));
      }),
    { arbitrary: { runs: 100 } },
  );

  // docs/reference/query.md, latestBy: "Even a tie below the maximum fails
  // evaluation." So arrival order can never pick the winner.
  it.effect.prop(
    `${name}: latestBy returns the same row for every arrival order`,
    {
      orders: Arbitrary.array(Arbitrary.schema(Schema.Literals([0, 1, 2, 0n, 1n, 2n])), {
        minLength: 1,
        maxLength: 4,
      }),
    },
    ({ orders }) =>
      Effect.gen(function* () {
        const Versions = Inbox.make("Versions", {
          schema: Schema.Struct({
            id: Schema.Int,
            key: Schema.Int,
            at: Schema.Union([Schema.Int, Schema.BigInt]),
          }),
        });

        const pipeline = Pipeline.make("Latest", {
          inboxes: [Versions],
          functions: [],
          outboxes: [],
        });

        const rows = orders.map((at, id) => ({ id, key: 0, at }));

        const latest = (arrived: typeof rows) =>
          Effect.gen(function* () {
            const service = yield* pipeline;
            yield* service.evaluate(Versions.insert(arrived), { id: "1" });

            return yield* service.evaluate(
              Query.from(Versions)
                .latestBy(
                  (r) => r.key,
                  (r) => r.at,
                )
                .select((r) => ({ id: r.id })),
            );
          }).pipe(Effect.provide(engine(pipeline)), Effect.option);

        const forward = yield* latest(rows);
        const backward = yield* latest(rows.toReversed());
        expect(forward).toEqual(backward);
      }),
    { arbitrary: { runs: 100 } },
  );
}

const byId = (rows: readonly unknown[]) =>
  (rows as readonly { id: number }[]).toSorted((a, b) => a.id - b.id);
