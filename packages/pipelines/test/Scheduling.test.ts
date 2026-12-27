import { expect, it } from "@effect/vitest";
import { Fn, Query, Resource, Worker } from "@tractorbeam/pipelines";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { combine } from "../src/internal/scheduling/resource.ts";
import { makeQueue } from "./assignments.ts";

it("requests can only read scalar expressions over their own input", () => {
  const quota = Resource.make("Quota", { request: Schema.Struct({ pages: Schema.Int }) });
  const count = Fn.make("Count", { input: Schema.Int, output: Schema.Int });
  const run = (n: number) => Effect.succeed(n);
  let saved: ReturnType<typeof quota.request>;

  count.toLayer({
    resources: (n) => {
      saved = quota.request({ pages: Query.add(n, 1) });
      return [saved];
    },
    run,
  });

  expect(() => count.toLayer({ resources: [saved], run })).toThrow(/another row/);
  expect(() => count.toLayer({ resources: () => [saved], run })).toThrow(/another row/);

  expect(() =>
    count.toLayer({ resources: (n) => [quota.request({ pages: count.call(n) })], run }),
  ).toThrow(/scalar/);

  expect(() =>
    count.toLayer({
      resources: (n) => [quota.request({ pages: Query.count().over({ orderBy: n }) })],
      run,
    }),
  ).toThrow(/scalar/);
});

it.effect("at the eligibility deadline, earlier preferences dominate and FIFO breaks ties", () =>
  Effect.gen(function* () {
    const scores = { priority: Schema.Int, affinity: Schema.Int };
    const gpu = Resource.make("GPU", { request: Schema.Struct(scores) });

    const render = Fn.make("Render", {
      input: Schema.Struct({ id: Schema.String, ...scores }),
      output: Schema.String,
      resources: [gpu],
      run: ({ id }) => Effect.succeed(id),
    });

    const queue = yield* makeQueue(Worker.make(render)).pipe(
      Effect.provide(
        gpu.layer(
          Resource.policy(({ clock }) =>
            Query.from(clock).select(({ now }) => ({ readyAt: Query.greatest(now, 713) })),
          ),
          Resource.policy(({ batch, queued }) =>
            Query.from(queued)
              .whereExists(batch, (q, b) => Query.lte(q.request.priority, b.request.priority))
              .aggregate(() => ({ score: Query.count() })),
          ),
          Resource.policy(({ batch }) =>
            Query.from(batch).select(({ request }) => ({ score: request.affinity })),
          ),
        ),
      ),
    );

    yield* queue.submit(render, [
      { id: "a", priority: 1, affinity: 100 },
      { id: "b", priority: 2, affinity: 0 },
      { id: "c", priority: 2, affinity: 1 },
      { id: "d", priority: 2, affinity: 1 },
    ]);

    const waiting = yield* queue.client.Acquire().pipe(Effect.forkChild);
    yield* TestClock.adjust(712);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    const grant = yield* Fiber.join(waiting);
    expect(grant.payload).toMatchObject({ inputs: [{ id: "c" }] });
  }),
);

const between = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

it.prop(
  "permanent vetoes dominate waits, and all time bounds must elapse",
  {
    decisions: Schema.Array(
      Schema.Struct({
        fits: Schema.optionalKey(Schema.Boolean),
        eligible: Schema.optionalKey(Schema.Boolean),
        readyAt: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
        score: Schema.optionalKey(Schema.Int),
      }),
    ),
    now: between(0, 3),
  },
  ({ decisions, now }) => {
    const result = combine(decisions, now);
    const deadline = Math.max(...decisions.map((d) => d.readyAt ?? 0));

    if (decisions.some((d) => d.fits === false)) {
      expect(result).toEqual({ status: "impossible" });
    } else if (deadline > now) {
      expect(result).toEqual({ status: "waiting", recheckAt: deadline });
    } else if (decisions.some((d) => d.eligible === false)) {
      expect(result).toEqual({ status: "waiting" });
    } else {
      expect(result).toEqual({ status: "ready", scores: decisions.flatMap((d) => d.score ?? []) });
    }
  },
);
