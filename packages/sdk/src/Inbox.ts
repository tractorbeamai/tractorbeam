import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as Stream from "effect/Stream";

import { named } from "./internal/service.ts";
import { stringify } from "./internal/value.ts";
import type { Fields } from "./Query.ts";

// A webhook adapter authenticates the original bytes before acknowledging durable
// receipt. Keep the provider delivery id separate from the user's row key. Replay
// from the inbox so a decoder can change without asking the sender to redeliver.
// The pipeline inbox is an append-only relation. Each connection sees only its
// authorized slice. Offset orders receipt, never the provider's revisions.
export const Delivery = Schema.Struct({
  endpoint: Schema.String,
  id: Schema.String,
  offset: Schema.BigInt,
  event: Schema.String,
  body: Schema.Uint8Array,
});
export type Delivery = typeof Delivery.Type;

export class Webhooks extends Context.Service<Webhooks, { deliveries: Stream.Stream<Delivery> }>()(
  "@tractorbeam/sdk/Inbox/Webhooks",
) {}

export class InboxError extends Schema.TaggedError<InboxError>("@tractorbeam/sdk/Inbox/InboxError")(
  "InboxError",
  {
    inbox: Schema.String,
    cause: Schema.Unknown,
  },
) {}

// Ingress owns synchronous verification. TODO: cover shared tokens, basic auth,
// raw-body HMAC and timestamped signatures before considering custom handlers.
// Keep user code visible as named Fns in the plan, including schema transforms.
export function webhook<N extends string, I, E>(
  name: N,
  connection: Context.Key<I, { readonly deliveries: Stream.Stream<Delivery, E> }>,
) {
  const inbox = Stream.unwrap(Effect.map(connection, (client) => client.deliveries));
  return make(name, {
    schema: Delivery,
    key: ({ endpoint, id }) => stringify([endpoint, id]),
    from: inbox,
  });
}

export type Insert<A = unknown> = {
  readonly inbox: string;
  readonly schema: Schema.Schema<A>;
  readonly rows: readonly A[];
};

export interface Inbox<N extends string, F extends Fields> extends Context.Service<
  `Inbox/${N}`,
  Stream.Stream<Schema.Struct.Type<F>, InboxError>
> {
  readonly id: N;
  readonly kind: "inbox";
  readonly schema: Schema.Struct<F>;
  readonly initial?: readonly Schema.Struct.Type<F>[];
  readonly recordKey?: (row: Schema.Struct.Type<F>) => string;
  readonly insert: (rows: readonly Schema.Struct.Type<F>[]) => Insert<Schema.Struct.Type<F>>;
  readonly layer: <E, R>(
    from: Stream.Stream<Schema.Struct.Type<F>, E, R>,
  ) => Layer.Layer<`Inbox/${N}`, never, R>;
}

// Any inbox a pipeline can list.
export interface Any extends Context.Key<`Inbox/${string}`, unknown> {
  readonly id: string;
  readonly kind: "inbox";
  readonly schema: Schema.Top;
  readonly initial?: readonly unknown[];
  recordKey?(row: unknown): string;
}

// Queries have one way to say a value is missing, `null`. An absent column would
// be neither null nor not null.
type Required<F extends Fields> = {
  readonly [K in keyof F]: F[K] extends { readonly "~type.optionality": "optional" }
    ? "Use Schema.NullOr instead of an optional column"
    : unknown;
};

function requireColumns(name: string, fields: Fields) {
  for (const [key, field] of Object.entries(fields)) {
    if (SchemaAST.isOptional(field.ast)) {
      throw new TypeError(
        `Inbox ${name}: column ${key} is optional. Use Schema.NullOr and insert null when there is no value.`,
      );
    }
  }
}

// Layers bind the transport. For pulls, emit triggers and model the read as a Fn.
// TODO: Commit cursors with raw pages, preserve CDC transaction boundaries and
// handle snapshot-to-log handoff and missing before-images.
function declare<N extends string, F extends Fields>(
  name: N,
  { schema, initial, key }: Options<F>,
): Inbox<N, F> {
  type A = Schema.Struct.Type<F>;
  const reader = named<Stream.Stream<A, InboxError>>()("Inbox", name);

  function layer<E, R>(from: Stream.Stream<A, E, R>) {
    return Layer.effect(
      reader,
      Effect.map(Effect.context<R>(), (context) =>
        Stream.provideContext(from, context).pipe(
          Stream.mapError((cause) => InboxError.make({ inbox: name, cause })),
        ),
      ),
    );
  }

  function insert(rows: readonly A[]): Insert<A> {
    return { inbox: name, schema, rows };
  }

  return Object.assign(reader, {
    id: name,
    schema,
    kind: "inbox" as const,
    layer,
    insert,
    ...(key && { recordKey: key }),
    ...(initial && { initial }),
  });
}

type Options<F extends Fields> = {
  schema: Schema.Struct<F> & { readonly fields: Required<NoInfer<F>> };
  key?: (row: Schema.Struct.Type<NoInfer<F>>) => string;
  initial?: readonly Schema.Struct.Type<NoInfer<F>>[];
};

const scalars = [
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.BigInt,
  Schema.Uint8Array,
  Schema.Null,
] as const;

type ScalarSchema = (typeof scalars)[number];
type Scalar = ScalarSchema["Type"];
type Row = Record<string, Scalar>;
type Inline = readonly [Row, ...Row[]];
type Widen<A, S extends ScalarSchema = ScalarSchema> = S extends ScalarSchema
  ? Extract<A, S["Type"]> extends never
    ? never
    : S["Type"]
  : never;
type Keys<A> = A extends unknown ? keyof A : never;
type Inferred<A extends Row> = { [K in keyof A & string]: Schema.Schema<Widen<A[K]>> };

function inferSchema(name: string, rows: Inline) {
  const keys = Object.keys(rows[0]);

  if (
    rows.some(
      (row) =>
        Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key)),
    )
  ) {
    throw new TypeError(
      `Inbox ${name}: every row needs the same columns. Use null for missing values.`,
    );
  }

  const fields = keys.map((key) => {
    const types = scalars.filter((schema) => {
      const matches = Schema.is(schema);
      return rows.some((row) => matches(row[key]));
    });

    return [key, types.length === 1 ? types[0]! : Schema.Union(types)] as const;
  });

  return Schema.Struct(Object.fromEntries(fields));
}

export function make<N extends string, const Rows extends Inline>(
  name: N,
  options: {
    initial: Rows & readonly Record<Keys<Rows[number]>, Scalar>[];
    key?: (row: Schema.Struct.Type<Inferred<NoInfer<Rows[number]>>>) => string;
    schema?: never;
    from?: never;
  },
): Inbox<N, Inferred<Rows[number]>>;
export function make<N extends string, F extends Fields, E, R>(
  name: N,
  options: Options<F> & {
    from: Stream.Stream<Schema.Struct.Type<NoInfer<F>>, E, R>;
  },
): Inbox<N, F> & { readonly Live: Layer.Layer<`Inbox/${N}`, never, R> };
export function make<N extends string, F extends Fields>(
  name: N,
  options: Options<F> & { from?: never },
): Inbox<N, F>;

export function make<N extends string, F extends Fields, E, R>(
  name: N,
  options:
    | (Options<F> & { from?: Stream.Stream<Schema.Struct.Type<F>, E, R> })
    | { initial: Inline; schema?: never; key?(row: Row): string },
) {
  if (!options.schema) {
    return declare(name, { ...options, schema: inferSchema(name, options.initial) });
  }

  requireColumns(name, options.schema.fields);
  const inbox = declare(name, options);
  return options.from ? Object.assign(inbox, { Live: inbox.layer(options.from) }) : inbox;
}
