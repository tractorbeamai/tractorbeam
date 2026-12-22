import type * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Predicate from "effect/Predicate";
import type * as Result from "effect/Result";
import * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";

const CallId = Schema.String.check(Schema.isUUID(4));
export const executionFields = {
  physicalCallId: CallId,
  attempts: Schema.NonEmptyArray(
    Schema.Struct({
      logicalCallId: CallId,
      attempt: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
};

// The contract between an engine and the workers it dispatches to. Engines
// implement the control group; workers expose one physical procedure per Fn
// and outbox.

// The engine chose an invalid batch, or the handler broke the one-output-per-input rule.
export class Rejected extends Schema.TaggedError<Rejected>(
  "@tractorbeam/sdk/WorkerProtocol/Rejected",
)("Rejected", { reason: Schema.Literals(["InvalidBatch", "WrongResultCount"]) }) {}

export class StaleAssignment extends Schema.TaggedError<StaleAssignment>(
  "@tractorbeam/sdk/WorkerProtocol/StaleAssignment",
)("StaleAssignment", {}) {}

export class InvalidCompletion extends Schema.TaggedError<InvalidCompletion>(
  "@tractorbeam/sdk/WorkerProtocol/InvalidCompletion",
)("InvalidCompletion", { cause: Schema.optional(Schema.Defect()) }) {}

export class UnknownProcedure extends Schema.TaggedError<UnknownProcedure>(
  "@tractorbeam/sdk/WorkerProtocol/UnknownProcedure",
)("UnknownProcedure", { tag: Schema.String }) {}

export const Call = Schema.Struct({ functionId: Schema.String, input: Schema.Json });
export const Results = Schema.Array(
  Schema.Struct({
    ...Call.fields,
    result: Schema.Result(Schema.Json, Schema.Json),
  }),
);
export const Suspended = Schema.TaggedStruct("Suspended", {
  calls: Schema.NonEmptyArray(Call),
});

// One RPC represents one physical call. The engine retains the ordered
// mapping to logical calls, even if a retry splits the batch across workers.
// The engine sends domain values, so the payload and replies use type schemas:
// input transformations (e.g. parsing an inbox envelope) must not run again
// when the transport decodes the request.
export type PhysicalRpc<
  N extends string = string,
  I extends Schema.Top = Schema.Top,
  O = unknown,
  E = unknown,
> = Rpc.Rpc<
  N,
  Schema.Codec<
    Schema.Struct.Type<typeof executionFields> & {
      readonly results?: typeof Results.Type | undefined;
      readonly inputs: Arr.NonEmptyReadonlyArray<I["Type"]>;
    }
  >,
  Schema.Codec<readonly (Result.Result<O, E> | typeof Suspended.Type)[]>,
  typeof Rejected
>;

export function batchRpc<const N extends string, I extends Schema.Top, O, E>(
  name: N,
  fn: {
    input: I;
    output: Schema.Schema<O>;
    error: Schema.Schema<E>;
  },
) {
  return Rpc.make(name, {
    payload: {
      ...executionFields,
      results: Schema.optionalKey(Schema.Never),
      inputs: fn.input.pipe(Schema.toType, Schema.NonEmptyArray),
    },
    success: Schema.Array(Schema.Result(Schema.toType(fn.output), Schema.toType(fn.error))),
    error: Rejected,
  });
}

// RPC tags are invariant. A deployment may contain any mix of literal tags.
export type Procedure = PhysicalRpc<any>;

const Token = Schema.NonEmptyString;

export const ParentSpan = Schema.Struct({
  traceId: Schema.String,
  spanId: Schema.String,
  sampled: Schema.Boolean,
});

// Keep only the RpcMessage.Request fields that survive a queue. Each RPC hop
// creates its own request ID and headers. An assignment always needs a reply.
// TODO: Authenticate the worker before granting access to inputs.
export const Control = RpcGroup.make(
  Rpc.make("Acquire", {
    success: Schema.Struct({
      token: Token,
      renewAfterMs: Schema.Int.check(Schema.isGreaterThan(0)),
      tag: Schema.String,
      payload: Schema.Json,
      // The span that requested this execution, when the engine traced it.
      parent: Schema.optional(ParentSpan),
    }),
  }),
  Rpc.make("Renew", { payload: { token: Token }, error: StaleAssignment }),
  // Resolve the token first. Only the original procedure can decode this exit.
  Rpc.make("Complete", {
    payload: { token: Token, exit: Schema.Json },
    error: Schema.Union([StaleAssignment, InvalidCompletion]),
  }),
);

export const exitCodec = (rpc: Procedure) => rpc.pipe(Rpc.exitSchema, Schema.toCodecJson);

export type Client = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof Control>,
  RpcClientError.RpcClientError
>;

// One slot long-polls only when free. Renewal loss interrupts execution; finishing
// execution stops renewal before reporting so a late renewal cannot race the ack.
export const take = Effect.fn("WorkerProtocol.take", { captureStackTrace: false })(function* <
  R extends Procedure,
>(
  engine: Client,
  group: RpcGroup.RpcGroup<R>,
  client: RpcClient.RpcClient.Flat<R, RpcClientError.RpcClientError>,
) {
  const { token, renewAfterMs, tag, payload, parent } = yield* engine.Acquire();
  const rpc: Procedure | undefined = group.requests.get(tag);

  if (!rpc) {
    return yield* UnknownProcedure.make({ tag });
  }

  // The lookup and payload decoder establish the tag/input correlation that
  // TypeScript loses when indexing a heterogeneous group by a runtime string.
  const input = yield* Schema.decodeEffect(Schema.toCodecJson(rpc.payloadSchema))(payload);

  const invoke = client as unknown as RpcClient.RpcClient.Flat<
    PhysicalRpc,
    RpcClientError.RpcClientError
  >;

  // Three attempts plus backoff fit within the two renewal intervals left
  // after the first heartbeat. Only the token-bound RPCs are safe to replay.
  const send = (
    request: Effect.Effect<
      void,
      StaleAssignment | InvalidCompletion | RpcClientError.RpcClientError
    >,
  ) =>
    request.pipe(
      Effect.timeoutOrElse({
        duration: renewAfterMs / 2,
        orElse: () =>
          RpcClientError.RpcClientError.make({
            reason: HttpClientError.HttpClientErrorSchema.make({
              kind: "TransportError",
              cause: new Cause.TimeoutError(),
            }),
          }),
      }),
      Effect.retry({
        times: 2,
        schedule: Schedule.exponential(renewAfterMs / 10),
        while: (error) =>
          Predicate.isTagged(error, "RpcClientError") &&
          Predicate.isTagged(error.reason, "HttpError") &&
          (error.reason.kind === "TransportError" || error.reason.kind === "DecodeError"),
      }),
    );

  const renew = send(engine.Renew({ token })).pipe(Effect.delay(renewAfterMs), Effect.forever);

  // Only report a procedure reply. Effect.exit would also capture transport
  // errors, local interruption and defects that may contain sensitive details.
  const call = invoke(tag, input);

  const exit = yield* (
    parent ? Effect.withParentSpan(call, Tracer.externalSpan(parent)) : call
  ).pipe(
    Effect.map(Exit.succeed),
    Effect.catchTag("Rejected", (rejection) => rejection.pipe(Exit.fail, Effect.succeed)),
    Effect.raceFirst(renew),
  );

  const encoded = yield* Schema.encodeEffect(exitCodec(rpc))(exit);
  yield* send(engine.Complete({ token, exit: encoded }));
});
