import type * as Arr from "effect/Array";
import type * as Layer from "effect/Layer";
import type * as Result from "effect/Result";
import * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { Requirement } from "./resource.ts";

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

export const RpcId = Symbol.for("@tractorbeam/sdk/Procedure/Rpc");
export const Resources = Symbol.for("@tractorbeam/sdk/Procedure/Resources");

type Binding<D, P extends Rpc.Any, Id> = {
  readonly definition: D;
  readonly [RpcId]: P;
  readonly [Resources]: readonly Requirement<never, Id>[];
};

export type AnyImplementation<D, P extends Rpc.Any = Rpc.Any> = Layer.Layer<
  never,
  never,
  object | string | symbol
> &
  Binding<D, P, string>;

export type Member<D> = (D & { readonly [RpcId]: Rpc.Any }) | AnyImplementation<D>;

export type HandlerLayer<D, P extends Rpc.Any, R, Id extends string = never> = Layer.Layer<
  Rpc.Handler<P["_tag"]>,
  never,
  Exclude<R, Scope.Scope>
> &
  Binding<D, P, Id>;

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

// RPC tags are invariant. A deployment may contain any mix of literal tags.
export type Procedure = PhysicalRpc<any>;

// RpcGroup looks up a tag in a union. For one generic tag TypeScript cannot
// reduce that lookup, but the handler belongs to this exact RPC.
export function handler<P extends Procedure, R>(rpc: P, run: Rpc.ToHandlerFn<P, R>) {
  const group = RpcGroup.make(rpc) as RpcGroup.RpcGroup<P> & {
    toLayerHandler(
      tag: P["_tag"],
      handler: typeof run,
    ): Layer.Layer<Rpc.Handler<P["_tag"]>, never, R>;
  };

  return group.toLayerHandler(rpc._tag, run);
}

const Token = Schema.NonEmptyString;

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
      parent: Schema.optional(
        Schema.Struct({ traceId: Schema.String, spanId: Schema.String, sampled: Schema.Boolean }),
      ),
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
