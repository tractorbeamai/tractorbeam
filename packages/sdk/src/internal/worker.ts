import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";

import type { Requirement } from "./resource.ts";
import {
  RpcId,
  Resources,
  type AnyImplementation,
  Control,
  type Client as EngineClient,
  type Procedure,
  type PhysicalRpc,
  type InvalidCompletion,
  type StaleAssignment,
  UnknownProcedure,
  exitCodec,
} from "./workerProtocol.ts";

export const Rpcs = Symbol.for("@tractorbeam/sdk/Worker/Rpcs");
export const Handlers = Symbol.for("@tractorbeam/sdk/Worker/Handlers");

export type Worker<R extends Rpc.Any, E, Services, Id = string> = {
  readonly [Rpcs]: RpcGroup.RpcGroup<R>;
  readonly [Handlers]: Layer.Layer<Rpc.ToHandler<R>, E, Services>;
  readonly [Resources]: ReadonlyMap<string, readonly Requirement<never, Id>[]>;
};

export type Implementation<R extends Rpc.Any = Rpc.Any> =
  | AnyImplementation<unknown, R>
  | { readonly Live: AnyImplementation<unknown, R> };
type Live<T> = T extends { readonly Live: infer L } ? L : T;

export type Implemented<R extends Rpc.Any = Procedure> = {
  readonly functions: readonly Implementation<R>[];
  readonly outboxes: readonly Implementation<R>[];
};

export type AnyWorker<E, Services, R extends Rpc.Any = Procedure, Id = string> = {
  readonly [Rpcs]: RpcGroup.Any & { readonly requests: ReadonlyMap<string, R> };
  readonly [Handlers]: Layer.Layer<never, E, Services>;
  readonly [Resources]: Worker<R, E, Services, Id>[typeof Resources];
};

export type Source<R extends Rpc.Any = Rpc.Any> = Implemented<R> | AnyWorker<unknown, unknown, R>;

export type From<S extends Source> =
  S extends Implemented<Rpc.Any>
    ? {
        rpc: Live<S["functions" | "outboxes"][number]>[typeof RpcId];
        handlers: Live<S["functions" | "outboxes"][number]>;
        resources: Effect.Services<
          Live<S["functions" | "outboxes"][number]>[typeof Resources][number]["prepare"]
        >;
      }
    : S extends AnyWorker<infer E, infer Services, infer R, infer Id>
      ? { rpc: R; handlers: Layer.Layer<never, E, Services>; resources: Id }
      : never;

/** Services needed to run handlers and enforce their resource policies in one engine. */
export type LocalRequirements<S extends Source> =
  | Layer.Services<From<S>["handlers"]>
  | From<S>["resources"];

export function make<const T extends readonly Implementation[]>(
  ...implementations: T
): Worker<
  Live<T[number]>[typeof RpcId],
  never,
  Layer.Services<Live<T[number]>>,
  Effect.Services<Live<T[number]>[typeof Resources][number]["prepare"]>
>;

export function make(
  ...implementations: readonly Implementation[]
): AnyWorker<unknown, unknown, Rpc.Any, unknown> {
  const layers = implementations.map((i) => ("Live" in i ? i.Live : i));
  const rpcs = RpcGroup.make(...layers.map((layer) => layer[RpcId]));

  if (rpcs.requests.size !== implementations.length) {
    throw new Error("Functions and outboxes must have unique names");
  }

  return {
    [Rpcs]: rpcs,
    [Handlers]: Layer.mergeAll(Layer.empty, ...layers),
    [Resources]: new Map(layers.map((layer) => [layer[RpcId]._tag, layer[Resources]])),
  };
}

// The engine's control client. Provide an RpcClient.Protocol to Client.layer.
export class Client extends Context.Service<Client>()("@tractorbeam/sdk/internal/worker/Client", {
  make: RpcClient.make(Control),
}) {
  static readonly layer = Layer.effect(this)(this.make);
}

export const slot = Effect.fnUntraced(function* <R extends Procedure>(
  engine: EngineClient,
  group: RpcGroup.RpcGroup<R>,
) {
  const invoke = yield* RpcTest.makeClient(group, { flatten: true });

  const run = take(engine, group, invoke).pipe(
    Effect.catchTag("StaleAssignment", () => Effect.void),
    Effect.forever,
  );

  return { run };
});

// One outbound slot. Keep both clients and the handler layer alive across takes.
const runWorker = Effect.fnUntraced(function* <R extends Procedure, E, Services>(
  worker: Worker<R, E, Services>,
) {
  const engine = yield* Client;
  const handlers = yield* Layer.build(worker[Handlers]);
  const { run } = yield* slot(engine, worker[Rpcs]).pipe(Effect.provideContext(handlers));
  return yield* run;
}, Effect.scoped);

export function run<S extends Source<Procedure>>(source: S) {
  return runWorker(from(source));
}

export function from<S extends Source>(
  source: S,
): Worker<
  From<S>["rpc"],
  Layer.Error<From<S>["handlers"]>,
  Layer.Services<From<S>["handlers"]>,
  From<S>["resources"]
>;

export function from(source: Source): AnyWorker<unknown, unknown, Rpc.Any, unknown> {
  return Rpcs in source ? source : make(...source.functions, ...source.outboxes);
}

// One slot long-polls only when free. Renewal loss interrupts execution; finishing
// execution stops renewal before reporting so a late renewal cannot race the ack.
export const take = Effect.fn("WorkerProtocol.take", { captureStackTrace: false })(function* <
  R extends Procedure,
>(
  engine: EngineClient,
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
