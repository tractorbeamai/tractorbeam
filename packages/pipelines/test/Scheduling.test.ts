import { expect, it } from "@effect/vitest";
import { Fn, Query, Resource, Worker } from "@tractorbeam/pipelines";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";

import { combine } from "../src/internal/scheduling/resource.ts";
import { Control } from "../src/internal/worker/protocol.ts";
import { makeQueue } from "./assignments.ts";

it.effect("earlier preferences dominate later ones, then FIFO breaks ties", () =>
  Effect.gen(function* () {
    const scores = { priority: Schema.Int, affinity: Schema.Int };
    const gpu = Resource.make("GPU", { demand: Schema.Struct(scores) });

    const render = Fn.make("Render", {
      input: Schema.Struct({ id: Schema.String, ...scores }),
      output: Schema.String,
      resources: [gpu.require({ priority: "priority", affinity: "affinity" })],
      run: ({ id }) => Effect.succeed(id),
    });

    const queue = yield* makeQueue(Worker.make(render)).pipe(
      Effect.provide(
        gpu.layer(
          Resource.policy(({ candidate }) =>
            Query.from(candidate).select(({ demand }) => ({ score: demand.priority })),
          ),
          Resource.policy(({ candidate }) =>
            Query.from(candidate).select(({ demand }) => ({ score: demand.affinity })),
          ),
        ),
      ),
    );

    const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));

    yield* queue.submit(render, [
      { id: "a", priority: 1, affinity: 100 },
      { id: "b", priority: 2, affinity: 0 },
      { id: "c", priority: 2, affinity: 1 },
      { id: "d", priority: 2, affinity: 1 },
    ]);

    const grant = yield* engine.Acquire();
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
