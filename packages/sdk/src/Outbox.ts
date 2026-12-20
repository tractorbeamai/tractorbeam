import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Procedure from "./internal/procedure.ts";
import type { PhysicalRpc } from "./internal/workerProtocol.ts";
import { Change, type Fields, type Output, type Query } from "./Query.ts";

// TODO: Commit the changes and their identity with the consumer checkpoint.
// On a lost acknowledgment retry the same id. A destination must
// deduplicate or transact that id with its write. Keyed mirrors also need ordering
// or a version fence so an old retry cannot resurrect a deleted row.
export type Delivery<F extends Fields> = {
  readonly deliveryId: string;
  readonly changes: readonly Change<Schema.Struct.Type<F>>[];
};
type Write<F extends Fields, E, R> = (batch: Delivery<F>) => Effect.Effect<void, E, R>;
export class OutboxError extends Schema.TaggedError<OutboxError>(
  "@tractorbeam/sdk/Outbox/OutboxError",
)("OutboxError", {
  outbox: Schema.String,
  deliveryId: Schema.String,
  cause: Schema.Unknown,
}) {}

// A delivery used up its attempts. Its outbox delivers nothing more, so every
// receipt that waits on this or a later delivery to it fails with this error.
// TODO: Expose undeliverable outboxes as a relation, as Fn exposes logicalCalls,
// and let an operator resume one after fixing its destination.
export class Undeliverable extends Schema.TaggedError<Undeliverable>(
  "@tractorbeam/sdk/Outbox/Undeliverable",
)("Undeliverable", { outbox: Schema.String, deliveryId: Schema.String, attempts: Schema.Int }) {}

// The logical declaration and its physical procedure, without a writer.
export interface Outbox<N extends string, P extends Fields, F extends Fields> {
  readonly [Procedure.ProcedureRpc]: PhysicalRpc<N, Schema.Codec<Delivery<P>>, void, OutboxError>;
  readonly toLayer: <E, R>(to: Write<P, E, R>) => Implementation<N, P, F, R>;
  readonly id: N;
  readonly schema: Schema.Struct<P> | Schema.Struct<F>;
  readonly query: Query<P>;
  readonly input: Schema.Codec<Delivery<P>>;
  readonly output: Schema.Void;
  readonly error: typeof OutboxError;
}

export type Implementation<
  N extends string,
  P extends Fields,
  F extends Fields,
  R,
> = Procedure.Implementation<Outbox<N, P, F>, Outbox<N, P, F>[typeof Procedure.ProcedureRpc], R>;

// Any declaration or implementation a pipeline can list.
export type Any = Procedure.Member<{
  readonly id: string;
  readonly query: Query<Fields>;
}>;

function declare<N extends string, P extends Fields, F extends Fields>(
  name: N,
  options: Output<P, F>,
): Outbox<N, P, F> {
  const schema = options.schema ?? options.query.schema;

  const input: Schema.Codec<Delivery<P>> = Schema.Struct({
    deliveryId: Schema.String,
    changes: options.query.schema.pipe(Change, Schema.Array),
  });

  const definition: Outbox<N, P, F> = {
    id: name,
    [Procedure.ProcedureRpc]: Procedure.procedure(name, {
      input,
      output: Schema.Void,
      error: OutboxError,
    }),
    toLayer: (to) =>
      Procedure.toLayer(definition, definition[Procedure.ProcedureRpc], {
        run: (delivery: Delivery<P>) =>
          to(delivery).pipe(
            Effect.mapError((cause) =>
              OutboxError.make({ outbox: name, deliveryId: delivery.deliveryId, cause }),
            ),
          ),
      }),
    schema,
    query: options.query,
    input,
    output: Schema.Void,
    error: OutboxError,
  };

  return definition;
}

export function make<
  N extends string,
  P extends Fields,
  F extends Fields = P,
  E = never,
  R = never,
>(
  name: N,
  options: Output<P, F> & { to: Write<NoInfer<P>, E, R> },
): Outbox<N, P, F> & { readonly Live: Implementation<N, P, F, R> };
export function make<N extends string, P extends Fields, F extends Fields = P>(
  name: N,
  options: Output<P, F> & { to?: never },
): Outbox<N, P, F>;

export function make<N extends string, P extends Fields, F extends Fields, E, R>(
  name: N,
  options: Output<P, F> & { to?: Write<P, E, R> },
) {
  const outbox = declare<N, P, F>(name, options);
  return options.to ? Object.assign(outbox, { Live: outbox.toLayer(options.to) }) : outbox;
}
