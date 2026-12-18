import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import type { Execution } from "./Execution.ts";
import { type Endpoint, procedure } from "./internal/procedure.ts";
import { named } from "./internal/service.ts";
import { Change, type Fields, type Mode, type Output, Plan, type Query } from "./Query.ts";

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
type Live<N extends string, R> = Layer.Layer<`Outbox/${N}`, never, Exclude<R, Execution>>;
export class OutboxError extends Schema.TaggedError<OutboxError>()("OutboxError", {
  outbox: Schema.String,
  deliveryId: Schema.String,
  cause: Schema.Unknown,
}) {}
type Options<P extends Fields, F extends Fields> = Output<P, F> & {
  query: { mode: Mode };
};

// The logical declaration and its physical procedure, without a writer.
export interface Definition<N extends string, P extends Fields, F extends Fields> extends Endpoint<
  N,
  Schema.Codec<Delivery<P>>,
  void,
  OutboxError,
  `Outbox/${N}`
> {
  readonly id: N;
  readonly schema: Schema.Struct<P> | Schema.Struct<F>;
  readonly query: Options<P, F>["query"];
  readonly input: Schema.Codec<Delivery<P>>;
  readonly output: Schema.Void;
  readonly error: typeof OutboxError;
}

export interface Implementation<
  N extends string,
  P extends Fields,
  F extends Fields,
  R,
> extends Definition<N, P, F> {
  readonly Live: Live<N, R>;
}

export interface Outbox<N extends string, P extends Fields, F extends Fields>
  extends
    Context.Service<`Outbox/${N}`, (delivery: Delivery<P>) => Effect.Effect<void, OutboxError>>,
    Definition<N, P, F> {
  readonly implement: <E, R>(to: Write<P, E, R>) => Implementation<N, P, F, R>;
}

// Any declaration or implementation a pipeline can list.
export interface Any {
  readonly id: string;
  readonly query: Query<Fields> & { readonly mode: Mode };
  readonly rpc: Rpc.Any;
}

function declare<N extends string, P extends Fields, F extends Fields>(
  name: N,
  options: Options<P, F>,
): Outbox<N, P, F> {
  const writer = named<(delivery: Delivery<P>) => Effect.Effect<void, OutboxError>>()(
    "Outbox",
    name,
  );

  function layer<E, R>(to: Write<P, E, R>): Live<N, R>;

  function layer<E, R>(to: Write<P, E, R>) {
    return Layer.effect(
      writer,
      Effect.map(
        Effect.context<R>(),
        (context) => (delivery: Delivery<P>) =>
          Effect.provideContext(to({ ...delivery, mode: options.query.mode }), context).pipe(
            Effect.mapError((cause) =>
              OutboxError.make({ outbox: name, deliveryId: delivery.deliveryId, cause }),
            ),
          ),
      ),
    );
  }

  const schema = options.schema ?? options.query[Plan];

  const input: Schema.Codec<Delivery<P>> = Schema.Struct({
    deliveryId: Schema.String,
    changes: options.query[Plan].pipe(Change, Schema.Array),
  });

  const target = procedure(
    name,
    { input, output: Schema.Void, error: OutboxError },
    Effect.map(writer, (run) => ({ run })),
  );

  const definition: Definition<N, P, F> = {
    id: name,
    ...target,
    schema,
    query: options.query,
    input,
    output: Schema.Void,
    error: OutboxError,
  };

  const implement = <E, R>(to: Write<P, E, R>) => ({ ...definition, Live: layer(to) });
  return Object.assign(writer, definition, { implement });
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
): Outbox<N, P, F> & { readonly Live: Live<N, R> };
export function make<N extends string, P extends Fields, F extends Fields = P>(
  name: N,
  options: Options<P, F> & { to?: never },
): Outbox<N, P, F>;

export function make<N extends string, P extends Fields, F extends Fields, E, R>(
  name: N,
  options: Options<P, F> & { to?: Write<P, E, R> },
) {
  const outbox = declare<N, P, F>(name, options);
  return options.to ? Object.assign(outbox, outbox.implement(options.to)) : outbox;
}
