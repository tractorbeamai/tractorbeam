import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { named } from "./internal/service.ts";
import type { Fields } from "./Query.ts";
import type { ZSet } from "./ZSet.ts";

// A webhook adapter authenticates the original bytes before acknowledging durable
// receipt. Keep the provider delivery id separate from the user's row key. Replay
// from the inbox so a decoder can change without asking the sender to redeliver.
// TODO: Persist raw payloads and deduplicate by connection, subscription and delivery id.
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
  "tractorbeam-effect-draft/Inbox/Webhooks",
) {}

export class InboxError extends Schema.TaggedError<InboxError>()("InboxError", {
  inbox: Schema.String,
  cause: Schema.Unknown,
}) {}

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
    from: Stream.map(inbox, (delivery) => [[delivery, 1n]] as const),
  });
}

// Layers bind the transport. For pulls, emit triggers and model the read as a Fn.
// TODO: Commit cursors with raw pages, preserve CDC transaction boundaries and
// handle snapshot-to-log handoff and missing before-images.
function declare<N extends string, F extends Fields>(name: N, schema: Schema.Struct<F>) {
  type A = Schema.Struct.Type<F>;
  const reader = named<Stream.Stream<ZSet<A>, InboxError>>()("Inbox", name);

  function layer<E, R>(from: Stream.Stream<ZSet<A>, E, R>) {
    return Layer.effect(
      reader,
      Effect.map(Effect.context<R>(), (context) =>
        Stream.provideContext(from, context).pipe(
          Stream.mapError((cause) => InboxError.make({ inbox: name, cause })),
        ),
      ),
    );
  }

  return Object.assign(reader, { id: name, schema, kind: "inbox" as const, layer });
}

type Declared<N extends string, F extends Fields> = ReturnType<typeof declare<N, F>>;
export function make<N extends string, F extends Fields, E, R>(
  name: N,
  options: {
    schema: Schema.Struct<F>;
    from: Stream.Stream<ZSet<Schema.Struct.Type<NoInfer<F>>>, E, R>;
  },
): Declared<N, F> & { readonly Live: Layer.Layer<`Inbox/${N}`, never, R> };
export function make<N extends string, F extends Fields>(
  name: N,
  options: { schema: Schema.Struct<F>; from?: never },
): Declared<N, F>;

export function make<N extends string, F extends Fields, E, R>(
  name: N,
  options: { schema: Schema.Struct<F>; from?: Stream.Stream<ZSet<Schema.Struct.Type<F>>, E, R> },
) {
  const inbox = declare(name, options.schema);
  return options.from ? Object.assign(inbox, { Live: inbox.layer(options.from) }) : inbox;
}
