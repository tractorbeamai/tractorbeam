import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { Database } from "./database.ts";
import * as EngineStorage from "./engineStorage.ts";
import { Requirements } from "./fn.ts";
import * as Leases from "./leases.ts";
import * as LogicalCall from "./logicalCall.ts";
import * as PhysicalCall from "./physicalCall.ts";
import type * as Pipeline from "./pipeline.ts";
import { EngineError } from "./pipelineEngine.ts";
import * as PipelineEngine from "./pipelineEngine.ts";
import { Resources } from "./procedure.ts";
import * as RegisteredPipeline from "./registeredPipeline.ts";
import * as Resource from "./resource.ts";
import * as ResourceBudgets from "./resourceBudgets.ts";
import * as Revision from "./revision.ts";
import * as Scheduler from "./scheduler.ts";
import * as SqlDatabase from "./sqlDatabase.ts";
import { project } from "./value.ts";
import * as Worker from "./worker.ts";
import {
  type PhysicalRpc,
  Rejected,
  Control,
  exitCodec,
  InvalidCompletion,
  type Procedure,
} from "./workerProtocol.ts";

type Pending = ResourceBudgets.Demand & {
  entry: Scheduler.Computation;
  rpc: Procedure;
  call: LogicalCall.Attempt;
  parent: { traceId: string; spanId: string; sampled: boolean } | undefined;
};

export class Unschedulable extends Schema.TaggedError<Unschedulable>(
  "@tractorbeam/sdk/internal/assignments/Unschedulable",
)("Unschedulable", { tag: Schema.String, index: Schema.Int }) {}

type State = Data.TaggedEnum<{
  Preparing: {};
  Pending: { item: Pending };
}>;

export const layerMemory = withDatabase(SqlDatabase.layerMemory);
export const layerSql = withDatabase(SqlDatabase.layer);

function withDatabase<E, R>(database: Layer.Layer<Database, E, R>) {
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
      : // A defect in one handler must not end the other calls this client is running.
        RpcTest.makeClient(rpcs, { flatten: true, disableFatalDefects: true });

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
      // Layers build once per runtime, so without `fresh` two engines would
      // share the first one's database.
    ).pipe(Layer.provide([protocol ?? worker[Worker.Handlers], Layer.fresh(database)]));

    return Worker.Rpcs in source ? Engine : source.layer.pipe(Layer.provide(Engine));
  }

  return local;
}

/** @internal */
export const layerAssignments = <S extends Worker.Source<Procedure>, E = never, R = never>(
  source: S,
  database: Layer.Layer<Database, E, R> = SqlDatabase.layerMemory,
) =>
  make(source).pipe(
    Effect.map(({ engine, layer }) =>
      Layer.merge(layer, Layer.succeed(PipelineEngine.PipelineEngine, engine)),
    ),
    Layer.unwrap,
    Layer.provide(database),
  );

type Registered = Effect.Success<ReturnType<typeof RegisteredPipeline.make>>;

const recheckAt = (evaluation: Resource.Evaluation) =>
  evaluation.status === "waiting" ? (evaluation.recheckAt ?? Infinity) : Infinity;

function payload(physicalCallId: string, calls: Arr.NonEmptyReadonlyArray<LogicalCall.Attempt>) {
  const results = calls.find((call) => call.results !== undefined)?.results;

  if (results && calls.length !== 1) {
    return Effect.fail(Rejected.make({ reason: "InvalidBatch" }));
  }

  return Effect.succeed({
    physicalCallId,
    attempts: Arr.map(calls, ({ logicalCallId, attempt }) => ({ logicalCallId, attempt })),
    inputs: Arr.map(calls, ({ input }) => input),
    ...(results && { results }),
  });
}

// A defect reaches the caller as the cause of an EngineError.
function failure(cause: Cause.Cause<EngineError>) {
  const error = Cause.squash(cause);
  return Schema.is(EngineError)(error) ? error : EngineError.make({ cause: error });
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

    const fiber = yield* Effect.forkChild(
      timeout === undefined
        ? call
        : call.pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.undefined })),
    );

    const exit = yield* Fiber.await(fiber);

    if (Exit.isFailure(exit)) {
      return Cause.hasInterruptsOnly(exit.cause)
        ? PhysicalCall.Outcome.Unknown()
        : PhysicalCall.Outcome.Rejected({ error: failure(exit.cause) });
    }

    return exit.value === undefined
      ? PhysicalCall.Outcome.Unknown()
      : PhysicalCall.Outcome.Replied({ replies: exit.value });
  });
}

const make = Effect.fnUntraced(function* <S extends Worker.Source<Procedure>>(source: S) {
  const worker = Worker.from(source);
  const group = worker[Worker.Rpcs];

  const storage = yield* EngineStorage.make(
    new Map([...worker[Resources].values()].flat().map(({ key, schema }) => [key, schema])),
  );

  const scope = yield* Effect.scope;
  const scheduler = yield* Scheduler.Scheduler;
  const pipelines = new Map<string, Registered>();

  const lookup = (tag: string): Effect.Effect<Procedure> => {
    const rpc = group.requests.get(tag);
    return rpc
      ? Effect.succeed(rpc)
      : Effect.die(`Missing implementation for function or outbox: ${tag}`);
  };

  // A grant holds capacity while its call runs. Until its pipeline registers,
  // only the lease shows that.
  const active = Effect.gen(function* () {
    const open = yield* storage.leases;
    const holders: { physicalCallId: string }[] = open.filter((l) => !pipelines.has(l.pipeline));

    for (const pipeline of pipelines.values()) {
      holders.push(...(yield* pipeline.running));
    }

    return holders.map((holder) => holder.physicalCallId);
  });

  const budgets = yield* ResourceBudgets.make(storage, worker[Resources], active);
  const held = yield* storage.leases;
  let nextGrant = held.reduce((next, l) => Math.max(next, l.grant + 1), budgets.nextGrant);

  const permit = yield* Semaphore.make(1);
  const stopped = Deferred.makeUnsafe<never, EngineError>();

  // Waiting is interruptible. Once admitted, prepare, persist and publish together.
  const exclusive = <A, E>(work: Effect.Effect<A, E>) =>
    work.pipe(Effect.uninterruptible, permit.withPermits(1));

  const stop = (cause: Cause.Cause<EngineError>) =>
    Deferred.fail(stopped, EngineError.make({ cause }));

  // Durable logical call status takes over when a physical call starts. Backoff and
  // replay preparation both reserve a logical call before it enters selection.
  const State = Data.taggedEnum<State>();
  const states = new Map<string, State>();

  function current(item: Pending) {
    const state = states.get(item.call.logicalCallId);
    return State.$is("Pending")(state) && state.item === item;
  }

  function* pending() {
    for (const state of states.values()) {
      if (State.$is("Pending")(state)) {
        yield state.item;
      }
    }
  }

  const queueSnapshot = Effect.fnUntraced(function* () {
    const items = [...pending()];

    if (!items.length) {
      return;
    }

    const jobs = new Map(items.map((item) => [item.entry.id, item]));
    const entries = new Map(items.map(({ entry }) => [entry.id, entry]));
    return {
      pending: [...entries.values()],
      check: yield* budgets.snapshot(items),
      batch(candidate: Scheduler.Candidate) {
        Scheduler.validate(entries, candidate);
        return Arr.map(candidate.calls, (id) => jobs.get(id)!);
      },
    };
  });

  let entryId = 0;
  const revision = yield* Revision.make;
  const latest = SubscriptionRef.get(revision);
  const wake = Revision.advance(revision);

  const enqueueBatch = Effect.fn("Scheduling.enqueue", { captureStackTrace: false })(function* (
    pipeline: string,
    rpc: Procedure,
    calls: readonly LogicalCall.Attempt[],
  ) {
    const { batch } = Context.get(rpc.annotations, Requirements);
    const maxSize = batch?.maxSize ?? 1;

    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      return yield* Effect.die("Invalid batch size");
    }

    const span = yield* Effect.option(Effect.currentSpan);

    const parent = Option.getOrUndefined(
      Option.map(span, ({ traceId, spanId, sampled }) => ({ traceId, spanId, sampled })),
    );

    const inputs = calls.map((call) => call.input);
    const demands = yield* budgets.prepare(rpc._tag, inputs);
    const now = yield* Clock.currentTimeMillis;
    const groupId = entryId;
    const check = yield* budgets.snapshot([...pending()]);
    const ready: Pending[] = [];

    for (const [index, call] of calls.entries()) {
      const entry = {
        id: entryId++,
        maxSize,
        batchKey: [groupId, ...(batch?.key ? project(call.input, batch.key) : [])],
      };

      const item = { pipeline, rpc, call, entry, index, demands, parent };

      const evaluation = yield* check([item], now);

      if (evaluation.status === "impossible") {
        return yield* Unschedulable.make({ tag: rpc._tag, index });
      }

      ready.push(item);
    }

    for (const item of ready) {
      const id = item.call.logicalCallId;

      // Preserve enqueue order, independent of how long preparation took.
      states.delete(id);
      states.set(id, State.Pending({ item }));
    }

    yield* wake;
  }, exclusive);

  const schedule = Effect.fnUntraced(function* (
    pipeline: string,
    rpc: Procedure,
    calls: readonly LogicalCall.Attempt[],
  ) {
    const fresh = calls.filter(({ logicalCallId }) => !states.has(logicalCallId));

    if (!fresh.length) {
      return;
    }

    for (const { logicalCallId } of fresh) {
      states.set(logicalCallId, State.Preparing());
    }

    yield* Effect.forEach(
      Map.groupBy(fresh, (call) => call.delay),
      ([ms, batch]) => {
        const work = enqueueBatch(pipeline, rpc, batch);
        return ms > 0 ? Effect.delay(work, ms) : work;
      },
      { concurrency: 16, discard: true },
    ).pipe(
      EngineError.refail,
      Effect.onErrorIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          exclusive(
            Effect.suspend(() => {
              const reserved = fresh.filter((call) => states.has(call.logicalCallId));
              return halt(pipeline, rpc, reserved, failure(cause));
            }),
          ).pipe(Effect.catchCause(stop)),
      ),
      Effect.forkIn(scope),
    );
  });

  // Records work that failed to start as `Stopped`. If storage can't record that
  // either, the engine stops.
  const halt = Effect.fnUntraced(function* (
    pipeline: string,
    rpc: Procedure,
    calls: readonly LogicalCall.Attempt[],
    error: EngineError,
  ) {
    const registered = pipelines.get(pipeline)!;
    const eligible = yield* registered.eligible(rpc._tag, calls);

    for (const { logicalCallId } of calls) {
      states.delete(logicalCallId);
    }

    if (eligible.size) {
      yield* registered.stop(rpc._tag, [...eligible], error);
    }
  });

  const wait = Effect.fnUntraced(function* (seen: number, deadline: number) {
    const delay = deadline - (yield* Clock.currentTimeMillis);

    if (delay > 0) {
      const signal = Revision.changed(revision, seen);
      yield* Number.isFinite(delay) ? Effect.timeoutOption(signal, delay) : signal;
    }
  });

  const settleLeased = Effect.fnUntraced(function* (
    lease: Leases.Lease,
    outcome: PhysicalCall.Outcome,
    at: number,
    exit?: Schema.Json,
  ) {
    const pipeline = pipelines.get(lease.pipeline);
    const physicalCall = pipeline && (yield* pipeline.find(lease.physicalCallId));

    if (!pipeline || !physicalCall) {
      if (exit !== undefined) {
        return yield* Effect.die("Missing running call for a live report");
      }

      yield* storage.release(lease);
      return yield* wake;
    }

    yield* pipeline.settle(physicalCall, outcome, at, { lease, exit });
  });

  const expire = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;

    for (const lease of yield* storage.leases) {
      if (lease.expires <= now) {
        yield* settleLeased(lease, PhysicalCall.Outcome.Unknown(), lease.expires);
      }
    }

    const open = yield* storage.leases;
    return open.reduce((at, lease) => Math.min(at, lease.expires), Infinity);
  });

  yield* exclusive(expire());

  yield* Effect.gen(function* () {
    while (true) {
      const seen = yield* latest;
      const deadline = yield* exclusive(expire());
      yield* wait(seen, deadline);
    }
  }).pipe(
    Effect.onErrorIf((cause) => !Cause.hasInterruptsOnly(cause), stop),
    Effect.forkScoped,
  );

  const authorize = Effect.fnUntraced(function* (
    items: Arr.NonEmptyReadonlyArray<Pending>,
    physicalCallId: string,
    at: number,
    grant: number,
    lease: Leases.Lease | undefined,
  ) {
    const { pipeline, rpc } = items[0];

    const physicalCall = PhysicalCall.running(
      rpc._tag,
      physicalCallId,
      at,
      Arr.map(items, (item) => item.call),
    );

    // The recorded status takes over from here. A failed start stops these calls.
    for (const { logicalCallId } of physicalCall.calls) {
      states.delete(logicalCallId);
    }

    const charges = budgets.charge(items, physicalCallId, grant, at);
    yield* pipelines.get(pipeline)!.start(physicalCall, { lease, charges });
  });

  const acquire = Effect.fnUntraced(function* <A>(
    prepare: (
      item: Pending,
      id: string,
      request: Effect.Success<ReturnType<typeof payload>>,
    ) => Effect.Effect<
      (grant: number, at: number) => { lease?: Leases.Lease; value: A },
      Schema.SchemaError
    >,
  ) {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      let deadline = Infinity;
      const seen = yield* latest;

      const snapshot = yield* queueSnapshot();

      if (snapshot) {
        const { pending, check, batch } = snapshot;

        const selected = yield* scheduler.select({
          now,
          pending,
          evaluate: (candidate) =>
            Effect.suspend(() => check(batch(candidate), now)).pipe(
              Effect.tap((evaluation) =>
                Effect.sync(() => {
                  deadline = Math.min(deadline, recheckAt(evaluation));
                }),
              ),
              Effect.orDie,
            ),
        });

        if (seen !== (yield* latest)) {
          continue;
        }

        if (selected) {
          const items = batch(selected);
          const { pipeline, rpc } = items[0];
          const calls = Arr.map(items, (item) => item.call);
          const physicalCallId = SecureRandom.uuidV4Unsafe();

          const encoded = yield* Effect.result(
            Effect.gen(function* () {
              const request = yield* payload(physicalCallId, calls);

              return yield* prepare(items[0], physicalCallId, request);
            }),
          );

          const granted = yield* exclusive(
            Effect.gen(function* () {
              const at = yield* Clock.currentTimeMillis;

              if (seen !== (yield* latest) && (items[0].demands.size || !items.every(current))) {
                return;
              }

              const registered = pipelines.get(pipeline)!;

              const eligible = yield* registered.eligible(rpc._tag, calls);

              const stale = items.filter(({ call }) => !eligible.has(call.logicalCallId));

              if (stale.length) {
                for (const { call } of stale) {
                  states.delete(call.logicalCallId);
                }

                yield* wake;
                return;
              }

              if (Result.isFailure(encoded)) {
                const error = EngineError.make({ cause: encoded.failure });
                yield* halt(pipeline, rpc, calls, error).pipe(Effect.orDie);
                return;
              }

              const evaluation = yield* check(items, at);

              if (evaluation.status !== "ready") {
                if (at !== now) {
                  const before = yield* check(items, now);

                  if (before.status === "ready") {
                    return;
                  }
                }

                deadline = Math.min(deadline, recheckAt(evaluation));
                return null;
              }

              const grant = nextGrant++;
              const { lease, value } = encoded.success(grant, at);

              const result = yield* Effect.result(
                authorize(items, physicalCallId, at, grant, lease),
              );

              if (Result.isFailure(result)) {
                yield* halt(pipeline, rpc, calls, result.failure).pipe(Effect.orDie);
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

      yield* wait(seen, deadline);
    }
  });

  // The engine can't go on without its storage or after a defect in selection.
  const orStop = <A>(work: Effect.Effect<A, EngineError>) =>
    work.pipe(
      Effect.onErrorIf((cause) => !Cause.hasInterruptsOnly(cause), stop),
      Effect.orDie,
    );

  const acquireLease = acquire(({ rpc, pipeline, parent }, id, request) =>
    Effect.map(
      Schema.encodeEffect(Schema.toCodecJson(rpc.payloadSchema))(request),
      (payload) => (grant, at) => {
        const { timeout } = Context.get(rpc.annotations, Requirements);

        const lease = Leases.issue(
          pipeline,
          id,
          grant,
          at,
          Duration.toMillis(timeout ?? Duration.infinity),
        );

        return {
          lease,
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
    Acquire: () => orStop(acquireLease),
    Renew: Effect.fnUntraced(function* ({ token }) {
      const now = yield* Clock.currentTimeMillis;

      yield* storage.renew(token, now);
      yield* wake;
    }, exclusive),
    Complete: Effect.fnUntraced(function* ({ token, exit }) {
      while (true) {
        const seen = yield* latest;
        const receivedAt = yield* Clock.currentTimeMillis;
        const lease = yield* storage.report(token, exit, receivedAt);

        if (!lease) {
          return;
        }

        const pipeline = pipelines.get(lease.pipeline);

        const physicalCall =
          pipeline && (yield* pipeline.find(lease.physicalCallId).pipe(Effect.orDie));

        if (!physicalCall) {
          yield* wait(seen, lease.expires);
          continue;
        }

        const rpc = yield* lookup(physicalCall.functionId);

        const reply = yield* Schema.decodeEffect(exitCodec(rpc))(exit).pipe(
          Effect.mapError((cause) => InvalidCompletion.make({ cause })),
        );

        if (Exit.isFailure(reply)) {
          if (reply.cause.reasons.length !== 1 || !Cause.isFailReason(reply.cause.reasons[0]!)) {
            return yield* InvalidCompletion.make();
          }
        } else if (reply.value.length !== physicalCall.calls.length) {
          return yield* InvalidCompletion.make();
        }

        const outcome = Exit.isSuccess(reply)
          ? PhysicalCall.Outcome.Replied({ replies: reply.value })
          : PhysicalCall.Outcome.Rejected({
              error: EngineError.make({ cause: Cause.squash(reply.cause) }),
            });

        return yield* exclusive(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const current = yield* storage.report(token, exit, now);

            if (current) {
              yield* settleLeased(current, outcome, now, exit).pipe(Effect.orDie);
            }
          }),
        );
      }
    }),
  });

  const selector = yield* Semaphore.make(1);

  const startDirect = acquire(({ pipeline, rpc }, physicalCallId, request) =>
    Effect.map(Schema.decodeEffect(Schema.toType(rpc.payloadSchema))(request), (input) => () => ({
      value: { registered: pipelines.get(pipeline)!, physicalCallId, rpc, input },
    })),
  ).pipe(selector.withPermits(1));

  const direct = (invoke: ReturnType<typeof makeInvoker>) =>
    Effect.gen(function* () {
      while (true) {
        const { registered, physicalCallId, rpc, input } = yield* orStop(startDirect);

        const outcome = yield* invoke(rpc, input);

        yield* exclusive(
          Effect.gen(function* () {
            const running = yield* registered.find(physicalCallId);
            const now = yield* Clock.currentTimeMillis;
            yield* registered.settle(running!, outcome, now);
          }),
        ).pipe(orStop);
      }
    });

  const register = Effect.fnUntraced(
    function* (pipeline: Pipeline.LogicalPlan) {
      const existing = pipelines.get(pipeline.name);

      // Two copies would each overwrite the other's stored state.
      if (existing) {
        return existing.plan === pipeline
          ? existing.operations
          : yield* Effect.die(`Conflicting pipeline declarations: ${pipeline.name}`);
      }

      const procedures = new Map<string, Procedure>();

      for (const procedure of [...pipeline.functions, ...pipeline.outboxes]) {
        const rpc = yield* lookup(procedure.id);
        procedures.set(procedure.id, rpc);
      }

      const registered = yield* RegisteredPipeline.make(pipeline, {
        storage,
        scope,
        exclusive,
        wake,
        stopped: Deferred.await(stopped),
        retry: (id) => Context.get(procedures.get(id)!.annotations, Requirements).retry,
        schedule: (id, calls) => schedule(pipeline.name, procedures.get(id)!, calls),
      });

      pipelines.set(pipeline.name, registered);
      yield* wake;
      return registered.operations;
    },
    exclusive,
    EngineError.refail,
  );

  return { engine: PipelineEngine.makeUnsafe({ register }), layer, direct };
});
