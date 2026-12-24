import { type Outbox, type Pipeline, Query } from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

// An insert is done once its changes are in the outbox. This continues until the
// destination has acknowledged them too, running `step` before each check.
export const delivered = <N extends string, P extends Query.Fields, F extends Query.Fields>(
  service: Pipeline.Service,
  outbox: Outbox.Outbox<N, P, F>,
  step: Effect.Effect<void> = Effect.void,
) =>
  step.pipe(
    Effect.andThen(
      service.evaluate(Query.from(outbox.deliveries).select((d) => ({ status: d.status }))),
    ),
    Effect.repeat({
      until: (rows) => rows.every(({ status }) => Predicate.isTagged(status, "Succeeded")),
    }),
  );
