import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";

import type { procedure } from "./procedure.ts";

type PhysicalRpc = ReturnType<typeof procedure>["rpc"];
// RPC tags are invariant. A deployment may contain any mix of literal tags.
export type Procedure = Rpc.Rpc<
  any,
  Schema.Codec<Rpc.Payload<PhysicalRpc>>,
  Schema.Codec<Rpc.Success<PhysicalRpc>>,
  Schema.Codec<Rpc.Error<PhysicalRpc>>
>;
export const Stale = Schema.TaggedStruct("StaleAssignment", {});
export const InvalidCompletion = Schema.TaggedStruct("InvalidCompletion", {});
const token = Schema.NonEmptyString;

// Keep only the RpcMessage.Request fields that survive a queue. Each RPC hop
// creates its own request ID and headers. An assignment always needs a reply.
// TODO: Authenticate the deployment and fence renewal and completion in storage.
export const Control = RpcGroup.make(
  Rpc.make("Acquire", {
    success: Schema.Struct({
      token,
      renewAfterMs: Schema.Int.check(Schema.isGreaterThan(0)),
      tag: Schema.String,
      payload: Schema.Json,
      traceId: Schema.optional(Schema.String),
      spanId: Schema.optional(Schema.String),
      sampled: Schema.optional(Schema.Boolean),
    }),
  }),
  Rpc.make("Renew", { payload: { token }, error: Stale }),
  // Resolve the token first. Only the original procedure can decode this exit.
  Rpc.make("Complete", {
    payload: { token, exit: Schema.Json },
    error: Schema.Union([Stale, InvalidCompletion]),
  }),
);

export const exitCodec = (rpc: Procedure) => rpc.pipe(Rpc.exitSchema, Schema.toCodecJson);

export type Client = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof Control>,
  RpcClientError.RpcClientError
>;

// One slot long-polls only when free. Renewal loss interrupts execution; finishing
// execution stops renewal before reporting so a late renewal cannot race the ack.
// TODO: Retry uncertain reports with the same token, never by re-running the handler.
export const take = Effect.fn("Worker.take")(function* <R extends Procedure>(
  engine: Client,
  group: RpcGroup.RpcGroup<R>,
  client: RpcClient.RpcClient.Flat<R, RpcClientError.RpcClientError>,
) {
  const { token, renewAfterMs, tag, payload, traceId, spanId, sampled } = yield* engine.Acquire();
  const rpc: Procedure | undefined = group.requests.get(tag);

  if (!rpc) {
    return yield* Effect.fail({ _tag: "UnknownProcedure" as const, tag });
  }

  // The lookup and payload decoder establish the tag/input correlation that
  // TypeScript loses when indexing a heterogeneous group by a runtime string.
  const input = yield* Schema.decodeEffect(Schema.toCodecJson(rpc.payloadSchema))(payload);

  const invoke = client as unknown as RpcClient.RpcClient.Flat<
    PhysicalRpc,
    RpcClientError.RpcClientError
  >;

  const renew = engine.Renew({ token }).pipe(Effect.delay(renewAfterMs), Effect.forever);

  // Only report a procedure reply. Effect.exit would also capture transport
  // errors, local interruption and defects that may contain sensitive details.
  const call = invoke(tag, input);

  const exit = yield* (
    traceId && spanId
      ? Effect.withParentSpan(call, Tracer.externalSpan({ traceId, spanId, sampled }))
      : call
  ).pipe(
    Effect.map(Exit.succeed),
    Effect.catchTag("Rejected", (rejection) => Effect.succeed(Exit.fail(rejection))),
    Effect.raceFirst(renew),
  );

  yield* engine.Complete({ token, exit: yield* Schema.encodeEffect(exitCodec(rpc))(exit) });
});
