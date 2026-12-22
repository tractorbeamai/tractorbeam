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
import * as Scheduler from "./scheduler.ts";
import * as SqlStorage from "./sqlStorage.ts";
import { type DatabaseError, Storage, layerMemory as memory } from "./storage.ts";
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
  Blocked: { cause: Cause.Cause<EngineError> };
}>;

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
      // Layers build once per runtime, so without `fresh` two engines would
      // share the first one's store.
    ).pipe(Layer.provide([protocol ?? worker[Worker.Handlers], Layer.fresh(storage)]));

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
        : PhysicalCall.Outcome.Rejected({ cause: exit.cause });
    }

    return exit.value === undefined
      ? PhysicalCall.Outcome.Unknown()
      : PhysicalCall.Outcome.Replied({ replies: exit.value });
  });
}

const make = Effect.fnUntraced(function* <S extends Worker.Source<Procedure>>(source: S) {
  const worker = Worker.from(source);
  const group = worker[Worker.Rpcs];
  const db = yield* Storage;
  const scope = yield* Effect.scope;
  const scheduler = yield* Scheduler.Scheduler;
  const pipelines = new Map<string, Registered>();

  const lookup = (tag: string): Effect.Effect<Procedure> => {
    const rpc = group.requests.get(tag);
    return rpc
      ? Effect.succeed(rpc)
      : Effect.die(`Missing implementation for function or outbox: ${tag}`);
  };

  const leases = yield* Leases.make(db).pipe(EngineError.refail);

  // A grant holds capacity while its call runs. Until its pipeline registers,
  // only the lease shows that.
  const active = Effect.gen(function* () {
    const running = new Map<string, ReadonlySet<string>>();

    for (const [name, pipeline] of pipelines) {
      const calls = yield* pipeline.running;
      running.set(name, new Set(calls.map((call) => call.physicalCallId)));
    }

    const open = yield* leases.open;

    return ({ pipeline, physicalCallId }: ResourceBudgets.Charge) =>
      running.get(pipeline)?.has(physicalCallId) ??
      open.some((l) => l.pipeline === pipeline && l.physicalCallId === physicalCallId);
  });

  const budgets = yield* ResourceBudgets.make(db, worker[Resources], active);
  const held = yield* leases.open.pipe(EngineError.refail);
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
  let changed = Deferred.makeUnsafe<void>();

  const wake = () => {
    const previous = changed;
    changed = Deferred.makeUnsafe();
    Deferred.doneUnsafe(previous, Effect.void);
  };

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

      const evaluation = yield* Effect.try({
        try: () => check([item], now),
        catch: (cause) => EngineError.make({ cause }),
      });

      if (evaluation.status === "impossible") {
        return yield* Unschedulable.make({ tag: rpc._tag, index });
      }

      ready.push(item);
    }

    for (const item of ready) {
      const id = item.call.logicalCallId;

      if (!State.$is("Blocked")(states.get(id))) {
        // Preserve enqueue order, independent of how long preparation took.
        states.delete(id);
        states.set(id, State.Pending({ item }));
      }
    }

    wake();
  }, exclusive);

  const schedule = Effect.fnUntraced(function* (
    pipeline: string,
    rpc: Procedure,
    calls: readonly LogicalCall.Attempt[],
    prepare?: (call: LogicalCall.Attempt) => Effect.Effect<LogicalCall.Attempt, Schema.SchemaError>,
  ) {
    const fresh = calls.filter(({ logicalCallId }) => !states.has(logicalCallId));

    if (!fresh.length) {
      return;
    }

    for (const { logicalCallId } of fresh) {
      states.set(logicalCallId, State.Preparing());
    }

    const inputs = prepare
      ? Effect.forEach(fresh, prepare, { concurrency: 1 })
      : Effect.succeed(fresh);

    yield* inputs.pipe(
      Effect.flatMap((attempts) =>
        Effect.forEach(
          Map.groupBy(attempts, (call) => call.delay),
          ([ms, batch]) => {
            const work = enqueueBatch(pipeline, rpc, batch);
            return ms > 0 ? Effect.delay(work, ms) : work;
          },
          { concurrency: 16, discard: true },
        ),
      ),
      EngineError.refail,
      Effect.onErrorIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          exclusive(
            Effect.gen(function* () {
              const ids = fresh.map((call) => call.logicalCallId).filter((key) => states.has(key));
              yield* pipelines.get(pipeline)!.block(ids, cause);
              wake();
            }),
          ).pipe(EngineError.refail, Effect.catchCause(stop)),
      ),
      Effect.forkIn(scope),
    );
  });

  const wait = Effect.fnUntraced(function* (revision: Deferred.Deferred<void>, deadline: number) {
    const delay = deadline - (yield* Clock.currentTimeMillis);

    if (delay > 0) {
      const signal = Deferred.await(revision);
      yield* Number.isFinite(delay) ? Effect.timeoutOption(signal, delay) : signal;
    }
  });

  // An answer can make a view fail, such as by an overflow. Stop the
  // calls that gave it, as for a malformed reply, and keep the other pipelines
  // running. An unavailable database says nothing about the answer.
  const settle = Effect.fnUntraced(function* (
    pipeline: Registered,
    physicalCall: PhysicalCall.Running,
    outcome: PhysicalCall.Outcome,
    at: number,
    close: ReturnType<typeof Leases.close> | Effect.Effect<void> = Effect.void,
  ) {
    const ids = physicalCall.calls.map((call) => call.logicalCallId);

    const record = (outcome: PhysicalCall.Outcome) =>
      db.transaction(Effect.andThen(close, pipeline.settle(physicalCall, outcome, at))).pipe(
        Effect.map((history) => ({
          history,
          rejection: PhysicalCall.Outcome.$is("Rejected")(outcome)
            ? { ids, cause: outcome.cause }
            : undefined,
        })),
        Effect.catchTags({
          SchemaError: (cause) => Effect.fail(EngineError.make({ cause })),
          ViewError: ({ cause }) => Effect.fail(EngineError.make({ cause })),
        }),
      );

    const { history, rejection } = yield* record(outcome).pipe(
      Effect.catchTag("EngineError", (error) =>
        record(PhysicalCall.Outcome.Rejected({ cause: Cause.fail(error) })),
      ),
    );

    yield* pipeline.follow(history, rejection);
  }, EngineError.refail);

  const settleLeased = Effect.fnUntraced(function* (
    lease: Leases.Lease,
    outcome: PhysicalCall.Outcome,
    at: number,
    exit?: Schema.Json,
  ) {
    const pipeline = pipelines.get(lease.pipeline);
    const physicalCall = pipeline && (yield* pipeline.find(lease.physicalCallId));
    const close = Leases.close(lease, exit);

    if (!pipeline || !physicalCall) {
      if (exit !== undefined) {
        return yield* Effect.die("Missing running call for a live report");
      }

      yield* db.transaction(close);
      return wake();
    }

    yield* settle(pipeline, physicalCall, outcome, at, close);
  }, EngineError.refail);

  const expire = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;

    for (const lease of yield* leases.open) {
      if (lease.expires <= now) {
        yield* settleLeased(lease, PhysicalCall.Outcome.Unknown(), lease.expires);
      }
    }

    const open = yield* leases.open;
    return open.reduce((at, lease) => Math.min(at, lease.expires), Infinity);
  }, EngineError.refail);

  yield* exclusive(expire());

  yield* Effect.gen(function* () {
    while (true) {
      const revision = changed;
      const deadline = yield* exclusive(expire());
      yield* wait(revision, deadline);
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

    const registered = pipelines.get(pipeline)!;

    const history = yield* db.transaction(
      Effect.gen(function* () {
        if (lease) {
          yield* Leases.grant(lease);
        }

        yield* budgets.charge(items, physicalCallId, grant, at);
        return yield* registered.start(physicalCall);
      }),
    );

    for (const { logicalCallId } of physicalCall.calls) {
      states.delete(logicalCallId);
    }

    yield* registered.follow(history);
  }, EngineError.refail);

  const block = Effect.fnUntraced(function* (
    items: Arr.NonEmptyReadonlyArray<Pending>,
    cause: EngineError,
  ) {
    yield* pipelines.get(items[0].pipeline)!.block(
      items.map((item) => item.call.logicalCallId),
      Cause.fail(cause),
    );

    wake();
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
      const revision = changed;

      const snapshot = yield* queueSnapshot();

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

        if (revision !== changed) {
          continue;
        }

        if (selected) {
          const items = batch(selected);
          const { pipeline, rpc } = items[0];
          const physicalCallId = SecureRandom.uuidV4Unsafe();

          const encoded = yield* Effect.result(
            Effect.gen(function* () {
              const request = yield* payload(
                physicalCallId,
                Arr.map(items, (item) => item.call),
              );

              return yield* prepare(items[0], physicalCallId, request);
            }),
          );

          const granted = yield* exclusive(
            Effect.gen(function* () {
              const at = yield* Clock.currentTimeMillis;

              if (revision !== changed && (items[0].demands.size || !items.every(current))) {
                return;
              }

              const registered = pipelines.get(pipeline)!;

              const eligible = yield* registered.eligible(
                rpc._tag,
                items.map(({ call }) => call),
              );

              const stale = items.filter(({ call }) => !eligible.has(call.logicalCallId));

              if (stale.length) {
                for (const { call } of stale) {
                  states.delete(call.logicalCallId);
                }

                wake();
                return;
              }

              if (Result.isFailure(encoded)) {
                yield* block(items, EngineError.make({ cause: encoded.failure }));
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

              const grant = nextGrant++;
              const { lease, value } = encoded.success(grant, at);

              const result = yield* Effect.result(
                authorize(items, physicalCallId, at, grant, lease),
              );

              if (Result.isFailure(result)) {
                yield* block(items, result.failure);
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
  });

  // The engine can't go on without its storage or after a defect in selection.
  const orStop = <A>(work: Effect.Effect<A, DatabaseError | EngineError>) =>
    work.pipe(
      EngineError.refail,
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

      yield* db.transaction(Leases.renew(token, now)).pipe(
        Effect.catchTags({
          DatabaseError: Effect.die,
          SchemaError: Effect.die,
          ViewError: Effect.die,
        }),
      );

      wake();
    }, exclusive),
    Complete: Effect.fnUntraced(function* ({ token, exit }) {
      while (true) {
        const revision = changed;
        const receivedAt = yield* Clock.currentTimeMillis;
        const lease = yield* leases.report(token, exit, receivedAt);

        if (!lease) {
          return;
        }

        const pipeline = pipelines.get(lease.pipeline);

        const physicalCall =
          pipeline && (yield* pipeline.find(lease.physicalCallId).pipe(Effect.orDie));

        if (!physicalCall) {
          yield* wait(revision, lease.expires);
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
            yield* settle(registered, running!, outcome, now);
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
        db,
        scope,
        exclusive,
        wake,
        stopped: Deferred.await(stopped),
        leased: Effect.map(
          leases.open,
          (open) =>
            new Set(open.filter((l) => l.pipeline === pipeline.name).map((l) => l.physicalCallId)),
        ),
        retry: (id) => Context.get(procedures.get(id)!.annotations, Requirements).retry,
        failure(id) {
          const state = states.get(id);
          return State.$is("Blocked")(state) ? state.cause : undefined;
        },
        block(id, cause) {
          states.set(id, State.Blocked({ cause }));
        },
        schedule: (id, calls, prepare) =>
          schedule(pipeline.name, procedures.get(id)!, calls, prepare),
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
