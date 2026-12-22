import * as Effect from "effect/Effect";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { Execution } from "../Execution.ts";
import { physicalCalls } from "./physicalCall.ts";
import { Change, type Fields, type Output, type Query } from "./query.ts";
import { validateRetry, type Retry } from "./retry.ts";
import {
  executionFields,
  Rejected,
  RpcId,
  Resources,
  type HandlerLayer,
  type Member,
  handler,
} from "./workerProtocol.ts";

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
    physicalCalls: physicalCalls(
      `@tractorbeam/sdk/Outbox/${name}/physicalCalls`,
      Schema.Void,
      Schema.String,
    ),
  } as const;
}

function deliveryRpc<N extends string, P extends Fields>(
  name: N,
  input: Schema.Codec<Delivery<P>>,
) {
  return Rpc.make(name, {
    payload: {
      ...executionFields,
      results: Schema.optionalKey(Schema.Never),
      inputs: input.pipe(Schema.toType, Schema.NonEmptyArray),
    },
    success: Schema.Array(Schema.Result(Schema.Void, Schema.toType(OutboxError))),
    error: Rejected,
  });
}

// The logical declaration and its physical procedure, without a writer.
export interface Outbox<N extends string, P extends Fields, F extends Fields> extends ReturnType<
  typeof relations<N, P>
> {
  readonly [RpcId]: ReturnType<typeof deliveryRpc<N, P>>;
  readonly retry: Retry;
  readonly toLayer: <E, R>(to: Write<P, E, R>) => Implementation<N, P, F, R>;
  readonly id: N;
  readonly schema: Schema.Struct<P> | Schema.Struct<F>;
  readonly query: Query<P>;
  readonly input: Schema.Codec<Delivery<P>>;
  readonly output: Schema.Void;
  readonly error: typeof OutboxError;
}

export type Implementation<N extends string, P extends Fields, F extends Fields, R> = HandlerLayer<
  Outbox<N, P, F>,
  Outbox<N, P, F>[typeof RpcId],
  Exclude<R, Execution>
>;

// Any declaration or implementation a pipeline can list.
export type Any = Member<Logical>;

type Options<P extends Fields, F extends Fields> = Output<P, F> & { readonly retry?: Retry };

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

  validateRetry(name, retry);

  const tables = relations<N, P>(name, options.query);

  const input: Schema.Codec<Delivery<P>> = Schema.Struct({
    deliveryId: Schema.String,
    changes: tables.deliveries.schema.fields.changes,
  });

  const rpc = deliveryRpc<N, P>(name, input);

  const definition: Outbox<N, P, F> = {
    id: name,
    retry,
    ...tables,
    [RpcId]: rpc,
    toLayer: (to) => {
      const handlers = handler(rpc, ({ inputs, results, ...execution }) => {
        if (results !== undefined || inputs.length !== 1 || execution.attempts.length !== 1) {
          return Effect.fail(Rejected.make({ reason: "InvalidBatch" }));
        }

        const delivery = inputs[0];
        return to(delivery).pipe(
          Effect.mapError((cause) =>
            OutboxError.make({ outbox: name, deliveryId: delivery.deliveryId, cause }),
          ),
          Effect.provideService(Execution, execution),
          Effect.scoped,
          Effect.result,
          Effect.map((result) => [result]),
        );
      });

      return Object.assign(handlers, { definition, [RpcId]: rpc, [Resources]: [] });
    },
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

export type Logical = {
  readonly id: string;
  readonly query: Query<Fields>;
  readonly retry: Retry;
  readonly deliveries: { id: string; schema: Schema.Top };
  readonly physicalCalls: { id: string; schema: Schema.Top };
};
