import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Procedure from "./internal/procedure.ts";
import { Change, type Fields, type Mode, type Output, Plan, type Query } from "./Query.ts";
import type { PhysicalRpc } from "./WorkerProtocol.ts";

// TODO: Commit the changes and their identity with the consumer checkpoint.
// On a lost acknowledgment retry the same id. A destination must
// deduplicate or transact that id with its write. Keyed mirrors also need ordering
// or a version fence so an old retry cannot resurrect a deleted row.
export type Delivery<F extends Fields> = {
  readonly deliveryId: string;
  readonly changes: readonly Change<Schema.Struct.Type<F>>[];
};
export type Batch<F extends Fields> = Delivery<F> & {
  readonly mode: Mode;
};
type Write<F extends Fields, E, R> = (batch: Batch<F>) => Effect.Effect<void, E, R>;
export class OutboxError extends Schema.TaggedError<OutboxError>()("OutboxError", {
  outbox: Schema.String,
  deliveryId: Schema.String,
  cause: Schema.Unknown,
}) {}
type Options<P extends Fields, F extends Fields> = Output<P, F> & {
  query: { mode: Mode };
};

// The logical declaration and its physical procedure, without a writer.
export interface Outbox<N extends string, P extends Fields, F extends Fields> {
  readonly rpc: PhysicalRpc<N, Schema.Codec<Delivery<P>>, void, OutboxError>;
  readonly toLayer: <E, R>(to: Write<P, E, R>) => Implementation<N, P, F, R>;
  readonly id: N;
  readonly schema: Schema.Struct<P> | Schema.Struct<F>;
  readonly query: Options<P, F>["query"];
  readonly input: Schema.Codec<Delivery<P>>;
  readonly output: Schema.Void;
  readonly error: typeof OutboxError;
}

export type Implementation<
  N extends string,
  P extends Fields,
  F extends Fields,
  R,
> = Procedure.Implementation<Outbox<N, P, F>, Outbox<N, P, F>["rpc"], R>;

// Any declaration or implementation a pipeline can list.
export type Any = Procedure.Member<{
  readonly id: string;
  readonly query: Query<Fields> & { readonly mode: Mode };
}>;

function declare<N extends string, P extends Fields, F extends Fields>(
  name: N,
  options: Options<P, F>,
): Outbox<N, P, F> {
  const schema = options.schema ?? options.query[Plan];

  const input: Schema.Codec<Delivery<P>> = Schema.Struct({
    deliveryId: Schema.String,
    changes: options.query[Plan].pipe(Change, Schema.Array),
  });

  const definition: Outbox<N, P, F> = {
    id: name,
    rpc: Procedure.procedure(name, { input, output: Schema.Void, error: OutboxError }),
    toLayer: (to) =>
      Procedure.toLayer(definition, definition.rpc, {
        run: (delivery: Delivery<P>) =>
          to({ ...delivery, mode: options.query.mode }).pipe(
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
  options: Options<P, F> & { to: Write<NoInfer<P>, E, R> },
): Outbox<N, P, F> & { readonly Live: Implementation<N, P, F, R> };
export function make<N extends string, P extends Fields, F extends Fields = P>(
  name: N,
  options: Options<P, F> & { to?: never },
): Outbox<N, P, F>;

export function make<N extends string, P extends Fields, F extends Fields, E, R>(
  name: N,
  options: Options<P, F> & { to?: Write<P, E, R> },
) {
  const outbox = declare<N, P, F>(name, options);
  return options.to ? Object.assign(outbox, { Live: outbox.toLayer(options.to) }) : outbox;
}
