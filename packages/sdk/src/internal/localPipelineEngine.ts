import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Journal from "./assignmentStorage.ts";
import type { Change } from "./engineWriter.ts";
import * as EngineWriter from "./engineWriter.ts";
import * as Execution from "./execution.ts";
import { Requirements } from "./fn.ts";
import * as Invocation from "./invocation.ts";
import * as Leases from "./leases.ts";
import type * as Pipeline from "./pipeline.ts";
import { EngineError } from "./pipelineEngine.ts";
import * as PipelineEngine from "./pipelineEngine.ts";
import { Resources } from "./procedure.ts";
import * as RegisteredPipeline from "./registeredPipeline.ts";
import * as Resource from "./resource.ts";
import * as ResourceBudgets from "./resourceBudgets.ts";
import * as Scheduler from "./scheduler.ts";
import * as Scheduling from "./scheduling.ts";
import type { Pending } from "./scheduling.ts";
import * as SqlStorage from "./sqlStorage.ts";
import { Storage, layerMemory as memory } from "./storage.ts";
import * as Worker from "./worker.ts";
import {
  type PhysicalRpc,
  Rejected,
  Control,
  exitCodec,
  InvalidCompletion,
  type Procedure,
  StaleAssignment,
} from "./workerProtocol.ts";

export { Unschedulable } from "./scheduling.ts";

export const layerMemory = withStorage(memory);
export const layerSql = withStorage(SqlStorage.layer);

function withStorage<E, R>(storage: Layer.Layer<Storage, E, R>) {
  function local<P extends Worker.Implemented, Id, Err, Services>(
    pipeline: P & {
      layer: Layer.Layer<Id, PipelineEngine.EngineError, PipelineEngine.PipelineEngine>;
    },
    protocol: Layer.Layer<RpcClient.Protocol, Err, Services>,
  ): Layer.Layer<
    Id,
    E | PipelineEngine.EngineError | Err,
    R | Services | Worker.From<P>["resources"]
  >;
  function local<P extends Worker.Implemented, Id>(
    pipeline: P & {
      layer: Layer.Layer<Id, PipelineEngine.EngineError, PipelineEngine.PipelineEngine>;
    },
  ): Layer.Layer<Id, E | PipelineEngine.EngineError, R | Worker.LocalRequirements<P>>;
  function local<Err, Services, ResourceId extends string>(
    worker: Worker.AnyWorker<Err, Services, Procedure, ResourceId>,
  ): Layer.Layer<
    PipelineEngine.PipelineEngine,
    E | Err | PipelineEngine.EngineError,
    R | Services | ResourceId
  >;

  function local<S extends Worker.Source<Procedure>, Id, Err, Services>(
    source: S & (Worker.AnyWorker<Err, Services> | { layer: Layer.Layer<Id, Err, Services> }),
    protocol?: Layer.Layer<RpcClient.Protocol, Err, Services>,
  ) {
    const worker = Worker.from(source);
    const rpcs = worker[Worker.Rpcs];

    const client = protocol
      ? RpcClient.make(rpcs, { flatten: true })
      : RpcTest.makeClient(rpcs, { flatten: true });

    const Engine = Layer.effect(
      PipelineEngine.PipelineEngine,
      Effect.gen(function* () {
        const invoke = yield* client;
        const { direct, engine } = yield* make(worker);
        const slot = direct(makeInvoker(invoke));

        yield* Effect.forEach(Effect.replicate(slot, 16), (run) => Effect.forkScoped(run), {
          concurrency: 1,
          discard: true,
        });

        return engine;
      }),
    ).pipe(Layer.provide([protocol ?? worker[Worker.Handlers], storage]));

    return Worker.Rpcs in source ? Engine : source.layer.pipe(Layer.provide(Engine));
  }

  return local;
}

/** @internal */
export const layerAssignments = <S extends Worker.Source<Procedure>, E = never, R = never>(
  source: S,
  storage: Layer.Layer<Storage, E, R> = memory,
) =>
  make(source).pipe(
    Effect.map(({ engine, layer }) =>
      Layer.merge(layer, Layer.succeed(PipelineEngine.PipelineEngine, engine)),
    ),
    Layer.unwrap,
    Layer.provide(storage),
  );

const recheckAt = (evaluation: Resource.Evaluation) =>
  evaluation.status === "waiting" ? (evaluation.recheckAt ?? Infinity) : Infinity;

function payload(executionId: string, calls: Arr.NonEmptyReadonlyArray<Invocation.Attempt>) {
  const results = calls.find((call) => call.results !== undefined)?.results;

  if (results && calls.length !== 1) {
    return Effect.fail(Rejected.make({ reason: "InvalidBatch" }));
  }

  return Effect.succeed({
    executionId,
    attempts: Arr.map(calls, ({ invocationId, attempt }) => ({ invocationId, attempt })),
    inputs: Arr.map(calls, ({ input }) => input),
    ...(results && { results }),
  });
}

// Both direct placements invoke an already authorized call. RpcTest skips wire codecs.
function makeInvoker<R extends Rpc.Any>(
  typed: RpcClient.RpcClient.Flat<R, RpcClientError.RpcClientError>,
) {
  const client = typed as unknown as RpcClient.RpcClient.Flat<
    PhysicalRpc,
    RpcClientError.RpcClientError
  >;

  return Effect.fnUntraced(function* (rpc: PhysicalRpc, input: Rpc.Payload<PhysicalRpc>) {
    const { timeout } = Context.get(rpc.annotations, Requirements);

    const call = client(rpc._tag, input).pipe(
      Effect.flatMap(Schema.decodeEffect(rpc.successSchema)),
      Effect.filterOrFail(
        (replies) => replies.length === input.inputs.length,
        () => Rejected.make({ reason: "WrongResultCount" }),
      ),
      // A dropped response body is uncertain. Malformed RPC data is a protocol error.
      Effect.catchTag("RpcClientError", (error) =>
        Predicate.isTagged(error.reason, "HttpError") &&
        (error.reason.kind === "TransportError" || error.reason.kind === "DecodeError")
          ? Effect.undefined
          : Effect.fail(error),
      ),
      EngineError.refail,
    );

    const invocation = yield* Effect.forkChild(
      timeout === undefined
        ? call
        : call.pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.undefined })),
    );

    const exit = yield* Fiber.await(invocation);

    if (Exit.isFailure(exit)) {
      return Cause.hasInterruptsOnly(exit.cause)
        ? Execution.Outcome.Unknown()
        : Execution.Outcome.Rejected({ cause: exit.cause });
    }

    return exit.value === undefined
      ? Execution.Outcome.Unknown()
      : Execution.Outcome.Replied({ replies: exit.value });
  });
}

const make = Effect.fnUntraced(function* <S extends Worker.Source<Procedure>>(source: S) {
  const worker = Worker.from(source);
  const group = worker[Worker.Rpcs];
  const db = yield* Storage;
  const writer = yield* EngineWriter.make(db);
  const scope = yield* Effect.scope;
  const scheduler = yield* Scheduler.Scheduler;
  const pipelines = new Map<string, Effect.Success<ReturnType<typeof RegisteredPipeline.make>>>();

  const lookup = (tag: string): Effect.Effect<Procedure> => {
    const rpc = group.requests.get(tag);
    return rpc
      ? Effect.succeed(rpc)
      : Effect.die(`Missing implementation for function or outbox: ${tag}`);
  };

  const { exclusive, stop } = writer;
  const leases = yield* Leases.make(db).pipe(EngineError.refail);
  const budgets = yield* ResourceBudgets.make(db, worker[Resources], active);
  const scheduling = Scheduling.make(writer, budgets);
  const { wake } = scheduling;
  let next = Math.max(leases.nextGrant, budgets.nextGrant);

  function active({ pipeline, executionId }: Journal.Charge) {
    const registered = pipelines.get(pipeline);
    return registered
      ? registered.running(executionId) !== undefined
      : leases.outstanding(pipeline, executionId);
  }

  const wait = Effect.fnUntraced(function* (revision: Deferred.Deferred<void>, deadline: number) {
    const delay = deadline - (yield* Clock.currentTimeMillis);

    if (delay > 0) {
      const signal = Deferred.await(revision);
      yield* Number.isFinite(delay) ? Effect.timeoutOption(signal, delay) : signal;
    }
  });

  const commit = Effect.fnUntraced(function* (...changes: readonly Change[]) {
    yield* writer.commit(...changes);
    wake();
  });

  const settleLeased = Effect.fnUntraced(function* (
    lease: Journal.Lease,
    outcome: Execution.Outcome,
    at: number,
    exit?: Schema.Json,
  ) {
    const pipeline = pipelines.get(lease.pipeline);
    const execution = pipeline?.running(lease.executionId);
    const close = leases.close(lease, exit);

    if (!pipeline || !execution) {
      if (exit !== undefined) {
        return yield* Effect.die("Missing running call for a live report");
      }

      return yield* commit(close);
    }

    const change = yield* pipeline.settle(execution, outcome, at);
    yield* commit(close, change);
  });

  const expire = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;

    for (const lease of leases.expired(now)) {
      yield* settleLeased(lease, Execution.Outcome.Unknown(), lease.expires);
    }

    return leases.nextExpiry();
  });

  yield* exclusive(expire());

  yield* Effect.gen(function* () {
    while (true) {
      const revision = scheduling.revision;
      const deadline = yield* exclusive(expire());
      yield* wait(revision, deadline);
    }
  }).pipe(
    Effect.onErrorIf((cause) => !Cause.hasInterruptsOnly(cause), stop),
    Effect.forkScoped,
  );

  const authorize = Effect.fnUntraced(function* (
    items: Arr.NonEmptyReadonlyArray<Pending>,
    executionId: string,
    at: number,
    grant: number,
    placement: Change | undefined,
  ) {
    const { pipeline, rpc } = items[0];

    const execution = Execution.running(
      rpc._tag,
      executionId,
      at,
      Arr.map(items, (item) => item.call),
    );

    const change = yield* pipelines.get(pipeline)!.start(execution);

    yield* commit(
      ...(placement ? [placement] : []),
      budgets.charge(items, executionId, grant, at),
      change,
    );
  });

  function block(items: Arr.NonEmptyReadonlyArray<Pending>, cause: EngineError) {
    pipelines.get(items[0].pipeline)!.block(
      items.map((item) => item.call.invocationId),
      Cause.fail(cause),
    );

    wake();
  }

  const acquire = Effect.fnUntraced(
    function* <A>(
      prepare: (
        item: Pending,
        id: string,
        request: Effect.Success<ReturnType<typeof payload>>,
      ) => Effect.Effect<
        (grant: number, at: number) => { change?: Change; value: A },
        Schema.SchemaError
      >,
    ) {
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        let deadline = Infinity;
        const revision = scheduling.revision;

        const snapshot = scheduling.snapshot();

        if (snapshot) {
          const { pending, check, batch } = snapshot;

          const selected = yield* scheduler.select({
            now,
            pending,
            evaluate: (candidate) => {
              const evaluation = check(batch(candidate), now);
              deadline = Math.min(deadline, recheckAt(evaluation));
              return evaluation;
            },
          });

          if (revision !== scheduling.revision) {
            continue;
          }

          if (selected) {
            const items = batch(selected);
            const { pipeline, rpc } = items[0];
            const executionId = SecureRandom.uuidV4Unsafe();

            const encoded = yield* Effect.result(
              Effect.gen(function* () {
                const request = yield* payload(
                  executionId,
                  Arr.map(items, (item) => item.call),
                );

                return yield* prepare(items[0], executionId, request);
              }),
            );

            const granted = yield* exclusive(
              Effect.gen(function* () {
                const at = yield* Clock.currentTimeMillis;

                if (
                  revision !== scheduling.revision &&
                  (items[0].demands.size || !items.every(scheduling.current))
                ) {
                  return;
                }

                const registered = pipelines.get(pipeline)!;
                const stale = items.filter(({ call }) => !registered.eligible(rpc._tag, call));

                if (stale.length) {
                  for (const { call } of stale) {
                    scheduling.remove(call.invocationId);
                  }

                  wake();
                  return;
                }

                if (Result.isFailure(encoded)) {
                  block(items, EngineError.make({ cause: encoded.failure }));
                  return;
                }

                const evaluation = check(items, at);

                if (evaluation.status !== "ready") {
                  if (at !== now && check(items, now).status === "ready") {
                    return;
                  }

                  deadline = Math.min(deadline, recheckAt(evaluation));
                  return null;
                }

                const grant = next++;
                const { change, value } = encoded.success(grant, at);

                const result = yield* Effect.result(
                  authorize(items, executionId, at, grant, change),
                );

                if (Result.isFailure(result)) {
                  block(items, result.failure);
                  return;
                }

                return value;
              }),
            );

            if (granted) {
              return granted;
            }

            if (granted === undefined) {
              continue;
            }
          }
        }

        yield* wait(revision, deadline);
      }
    },
    Effect.onErrorIf((cause: Cause.Cause<never>) => !Cause.hasInterruptsOnly(cause), stop),
  );

  const acquireLease = acquire(({ rpc, pipeline, parent }, id, request) =>
    Effect.map(
      Schema.encodeEffect(Schema.toCodecJson(rpc.payloadSchema))(request),
      (payload) => (grant, at) => {
        const { timeout } = Context.get(rpc.annotations, Requirements);

        const lease = leases.issue(
          pipeline,
          id,
          grant,
          at,
          Duration.toMillis(timeout ?? Duration.infinity),
        );

        return {
          change: lease,
          value: {
            token: lease.token,
            renewAfterMs: Leases.renewAfterMs,
            tag: rpc._tag,
            payload,
            ...(parent && { parent }),
          },
        };
      },
    ),
  );

  const layer = Control.toLayer({
    Acquire: () => acquireLease,
    Renew: Effect.fnUntraced(function* ({ token }) {
      const now = yield* Clock.currentTimeMillis;
      const renewal = leases.renew(token, now);

      if (!renewal) {
        return yield* StaleAssignment.make();
      }

      yield* writer.commit(renewal).pipe(Effect.orDie);
    }, exclusive),
    Complete: Effect.fnUntraced(function* ({ token, exit }) {
      while (true) {
        const revision = scheduling.revision;
        const receivedAt = yield* Clock.currentTimeMillis;
        const lease = yield* leases.report(token, exit, receivedAt);

        if (!lease) {
          return;
        }

        const execution = pipelines.get(lease.pipeline)?.running(lease.executionId);

        if (!execution) {
          yield* wait(revision, lease.expires);
          continue;
        }

        const rpc = yield* lookup(execution.functionId);

        const reply = yield* Schema.decodeEffect(exitCodec(rpc))(exit).pipe(
          Effect.mapError((cause) => InvalidCompletion.make({ cause })),
        );

        if (Exit.isFailure(reply)) {
          if (reply.cause.reasons.length !== 1 || !Cause.isFailReason(reply.cause.reasons[0]!)) {
            return yield* InvalidCompletion.make();
          }
        } else if (reply.value.length !== execution.invocations.length) {
          return yield* InvalidCompletion.make();
        }

        const outcome = Exit.isSuccess(reply)
          ? Execution.Outcome.Replied({ replies: reply.value })
          : Execution.Outcome.Rejected({
              cause: Cause.map(reply.cause, (cause) => EngineError.make({ cause })),
            });

        return yield* exclusive(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const current = yield* leases.report(token, exit, now);

            if (current) {
              yield* settleLeased(current, outcome, now, exit).pipe(Effect.orDie);
            }
          }),
        );
      }
    }),
  });

  const selector = yield* Semaphore.make(1);

  const startDirect = acquire(({ pipeline, rpc }, executionId, request) =>
    Effect.map(Schema.decodeEffect(Schema.toType(rpc.payloadSchema))(request), (input) => () => ({
      value: { registered: pipelines.get(pipeline)!, executionId, rpc, input },
    })),
  ).pipe(selector.withPermits(1));

  const direct = (invoke: ReturnType<typeof makeInvoker>) =>
    Effect.gen(function* () {
      while (true) {
        const { registered, executionId, rpc, input } = yield* startDirect;

        const outcome = yield* invoke(rpc, input);

        yield* exclusive(
          Effect.gen(function* () {
            const execution = registered.running(executionId)!;
            const now = yield* Clock.currentTimeMillis;
            const change = yield* registered.settle(execution, outcome, now);

            yield* commit(change);
          }),
        ).pipe(Effect.onErrorIf((cause) => !Cause.hasInterruptsOnly(cause), stop));
      }
    });

  const register = Effect.fnUntraced(
    function* (pipeline: Pipeline.LogicalPlan) {
      const procedures = new Map<string, Procedure>();

      for (const procedure of [...pipeline.functions, ...pipeline.outboxes]) {
        const rpc = yield* lookup(procedure.id);
        procedures.set(procedure.id, rpc);
      }

      const registered = yield* RegisteredPipeline.make(pipeline, {
        scope,
        writer,
        scheduling,
        procedures,
        outstanding: leases.outstanding,
      });

      pipelines.set(pipeline.name, registered);
      wake();
      return registered.operations;
    },
    exclusive,
    EngineError.refail,
  );

  return { engine: PipelineEngine.makeUnsafe({ register }), layer, direct };
});
