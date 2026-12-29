import * as Effect from "effect/Effect";
import * as Inspectable from "effect/Inspectable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  Logical,
  type LogicalCalls,
  type Procedure,
  type Retry,
  validateRetry,
} from "./execution/logicalCall.ts";
import { Execution, physicalCalls } from "./execution/physicalCall.ts";
import {
  Change,
  type Expression,
  type Fields,
  from,
  type Output,
  type Query,
} from "./query/query.ts";
import { batchRpc, Rejected } from "./worker/protocol.ts";
import * as Worker from "./worker/worker.ts";

// A destination must deduplicate deliveryId or transact it with its write.
export type Delivery<F extends Fields> = {
  readonly deliveryId: string;
  readonly changes: readonly Change<Schema.Struct.Type<F>>[];
};
type Write<F extends Fields, E, R> = (batch: Delivery<F>) => Effect.Effect<void, E, R>;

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

function historyTables<N extends string, P extends Fields>(name: N, query: Query<P>) {
  const changes = query.schema.pipe(Change, Schema.Array);
  return {
    deliveries: {
      kind: "table",
      id: `@tractorbeam/pipelines/Outbox/${name}/deliveries`,
      schema: Schema.Struct({
        deliveryId: Schema.String.check(Schema.isUUID(4)),
        changes,
        attempt: Schema.Int,
        status: Status,
      }),
    },
    physicalCalls: physicalCalls(
      `@tractorbeam/pipelines/Outbox/${name}/physicalCalls`,
      Schema.Void,
      Schema.String,
    ),
  } as const;
}

export type Logical = Procedure & {
  readonly query: Query<Fields>;
  readonly deliveries: { id: string; schema: Schema.Top };
  readonly physicalCalls: { id: string; schema: Schema.Top };
};

// The logical declaration and its physical procedure, without a writer.
export interface Outbox<N extends string, P extends Fields, F extends Fields> extends ReturnType<
  typeof historyTables<N, P>
> {
  readonly [Logical]: Logical;
  readonly [Worker.RpcId]: ReturnType<typeof batchRpc<N, Schema.Codec<Delivery<P>>, void, string>>;
  readonly retry: Retry;
  readonly toLayer: <E, R>(to: Write<P, E, R>) => Implementation<N, P, F, R>;
  readonly id: N;
  readonly schema: Schema.Struct<P> | Schema.Struct<F>;
  readonly query: Query<P>;
  readonly input: Schema.Codec<Delivery<P>>;
  readonly output: Schema.Void;
  // What the write's failure said. Its own type may not survive a trip from a worker.
  readonly error: Schema.String;
}

export type Implementation<
  N extends string,
  P extends Fields,
  F extends Fields,
  R,
> = Worker.HandlerLayer<Outbox<N, P, F>, Outbox<N, P, F>[typeof Worker.RpcId], R>;

// Any declaration or implementation a pipeline can list.
export type Any = Worker.Member<{ readonly [Logical]: Logical }>;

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

  const tables = historyTables<N, P>(name, options.query);

  const input: Schema.Codec<Delivery<P>> = Schema.Struct({
    deliveryId: Schema.String,
    changes: tables.deliveries.schema.fields.changes,
  });

  const contract = { input, output: Schema.Void, error: Schema.String };
  const rpc = batchRpc(name, contract);

  const definition: Outbox<N, P, F> = {
    id: name,
    retry,
    ...tables,
    ...contract,
    [Logical]: {
      ...tables,
      ...contract,
      kind: "Outbox",
      id: name,
      input: Schema.Struct({
        deliveryId: Schema.String,
        changes: options.query.schema.pipe(Schema.toType, Change, Schema.Array),
      }),
      status: Status,
      retry,
      query: options.query,
    },
    [Worker.RpcId]: rpc,
    toLayer: (to) =>
      Worker.handlerLayer(
        definition,
        rpc,
        { replays: false, resources: [] },
        ({ inputs, results, ...execution }) => {
          if (results !== undefined || inputs.length !== 1 || execution.members.length !== 1) {
            return Effect.fail(Rejected.make({ reason: "InvalidBatch" }));
          }

          return to(inputs[0]).pipe(
            Effect.mapError((failure) => Inspectable.toStringUnknown(failure)),
            Effect.provideService(Execution, execution),
            Effect.result,
            Effect.map((result) => [result]),
          );
        },
      ),
    schema,
    query: options.query,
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

/** The rows of an outbox's query as its deliveries record them. */
export const encodeRows = ({ schema }: Query<Fields>, rows: readonly unknown[]) =>
  Schema.encodeUnknownEffect(schema.pipe(Schema.toType, Schema.toCodecJson, Schema.Array))(rows);

// The changes for rows that gained or lost this many copies.
export function changes(
  { schema }: Query<Fields>,
  rows: readonly { readonly row: unknown; readonly copies: number }[],
) {
  const decode = schema.pipe(Schema.toType, Schema.toCodecJson, Schema.decodeUnknownOption);

  return rows.flatMap(({ row, copies }) => {
    // The query had other columns when it delivered this row, so it can't remove it now.
    const found = decode(row, { onExcessProperty: "error" });

    return Option.toArray(found).flatMap((row) =>
      Array.from({ length: Math.abs(copies) }, () => ({
        _tag: copies < 0 ? ("Remove" as const) : ("Insert" as const),
        row,
      })),
    );
  });
}

// Stored deliveries as queries see them.
export const visible = (deliveries: LogicalCalls) =>
  from(deliveries).select(({ logicalCallId, input, attempt, status }) => ({
    deliveryId: logicalCallId,
    changes: (input as unknown as Record<"changes", Expression<unknown, "subquery">>).changes,
    attempt,
    status,
  }));
