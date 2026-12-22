import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Fn from "./internal/fn.ts";
import type { LogicalOutbox } from "./internal/pipeline.ts";
import * as Procedure from "./internal/procedure.ts";
import { Change, type Fields, type Output, type Query } from "./Query.ts";

// A destination must deduplicate deliveryId or transact it with its write.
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

// A delivery used up its attempts, so it is `Failed` or `Indeterminate`. Its
// outbox delivers nothing more, so every evaluation waiting on this or a later
// delivery to it fails with this error.
export class Undeliverable extends Schema.TaggedError<Undeliverable>(
  "@tractorbeam/sdk/Outbox/Undeliverable",
)("Undeliverable", { outbox: Schema.String, deliveryId: Schema.String, attempts: Schema.Int }) {}

export const Status = Schema.TaggedUnion({
  Queued: {},
  Running: {},
  Retrying: { error: Schema.String },
  Stopped: { reason: Schema.String },
  Indeterminate: {},
  Succeeded: {},
  Failed: { error: Schema.String },
});
export type Status = typeof Status.Type;

function relations<N extends string, P extends Fields>(name: N, query: Query<P>) {
  const changes = query.schema.pipe(Change, Schema.Array);
  return {
    deliveries: {
      kind: "table",
      id: `@tractorbeam/sdk/Outbox/${name}/deliveries`,
      schema: Schema.Struct({
        deliveryId: Schema.String.check(Schema.isUUID(4)),
        changes,
        attempt: Schema.Int,
        status: Status,
      }),
    },
    physicalCalls: Fn.physicalCalls(
      `@tractorbeam/sdk/Outbox/${name}/physicalCalls`,
      Schema.Void,
      Schema.String,
    ),
  } as const;
}

// The logical declaration and its physical procedure, without a writer.
export interface Outbox<N extends string, P extends Fields, F extends Fields> extends ReturnType<
  typeof relations<N, P>
> {
  readonly [Procedure.RpcId]: ReturnType<typeof Procedure.delivery<N, Delivery<P>, OutboxError>>;
  readonly retry: LogicalOutbox["retry"];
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
> = Procedure.Implementation<Outbox<N, P, F>, Outbox<N, P, F>[typeof Procedure.RpcId], R>;

// Any declaration or implementation a pipeline can list.
export type Any = Procedure.Member<LogicalOutbox>;

type Options<P extends Fields, F extends Fields> = Output<P, F> &
  Pick<Fn.ExecutionOptions, "retry">;

function declare<N extends string, P extends Fields, F extends Fields>(
  name: N,
  options: Options<P, F>,
): Outbox<N, P, F> {
  const schema = options.schema ?? options.query.schema;

  const retry = options.retry ?? {
    maxAttempts: 10,
    initialDelay: "1 second",
    maxDelay: "5 minutes",
  };

  Fn.validateRetry(name, retry);

  const tables = relations<N, P>(name, options.query);

  const input: Schema.Codec<Delivery<P>> = Schema.Struct({
    deliveryId: Schema.String,
    changes: tables.deliveries.schema.fields.changes,
  });

  const definition: Outbox<N, P, F> = {
    id: name,
    retry,
    ...tables,
    [Procedure.RpcId]: Procedure.delivery(name, input, OutboxError),
    toLayer: (to) =>
      Procedure.writerLayer(definition, definition[Procedure.RpcId], (delivery) =>
        to(delivery).pipe(
          Effect.mapError((cause) =>
            OutboxError.make({ outbox: name, deliveryId: delivery.deliveryId, cause }),
          ),
        ),
      ),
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
