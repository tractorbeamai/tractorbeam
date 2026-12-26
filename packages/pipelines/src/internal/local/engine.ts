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
import * as Order from "effect/Order";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { EngineError } from "../engine.ts";
import * as PipelineEngine from "../engine.ts";
import * as PhysicalCall from "../execution/physicalCall.ts";
import { Requirements } from "../fn.ts";
import type { Fields, Query } from "../query/query.ts";
import { Observers } from "../registration/pipeline.ts";
import type * as Pipeline from "../registration/pipeline.ts";
import { resourceBudgets, fifo, type Item } from "../scheduling/scheduler.ts";
import type { Lease } from "../storage/assignments.ts";
import * as Storage from "../storage/storage.ts";
import {
  type PhysicalRpc,
  Rejected,
  type Procedure,
  Control,
  exitCodec,
  InvalidCompletion,
  lostReply,
} from "../worker/protocol.ts";
import * as Worker from "../worker/worker.ts";
import * as Assignments from "./assignments.ts";
import * as LocalPipeline from "./pipeline.ts";
import * as Preview from "./preview.ts";

export class Unschedulable extends Schema.TaggedError<Unschedulable>(
  "@tractorbeam/pipelines/internal/assignments/Unschedulable",
)("Unschedulable", { tag: Schema.String, logicalCallId: PhysicalCall.logicalCallId }) {}

const StorageLayer = Storage.layer.pipe(
  Layer.catchTag("StorageError", (cause) =>
    Layer.effectContext<Storage.Storage, EngineError, never>(EngineError.make({ cause })),
  ),
);

export const layerSql = withStorage(StorageLayer);

function withStorage<E, R>(storage: Layer.Layer<Storage.Storage, E, R>) {
  function local<P extends Worker.Implemented, Id, Err, Services>(
    pipeline: P & {
      layer: Layer.Layer<Id, EngineError, PipelineEngine.PipelineEngine>;
    },
    protocol: Layer.Layer<RpcClient.Protocol, Err, Services>,
  ): Layer.Layer<Id, E | EngineError | Err, R | Services | Worker.From<P>["resources"]>;
  function local<P extends Worker.Implemented, Id>(
    pipeline: P & {
      layer: Layer.Layer<Id, EngineError, PipelineEngine.PipelineEngine>;
    },
  ): Layer.Layer<Id, E | EngineError, R | Worker.LocalRequirements<P>>;
  function local<Err, Services, ResourceId extends string>(
    worker: Worker.AnyWorker<Err, Services, Procedure, ResourceId>,
  ): Layer.Layer<PipelineEngine.PipelineEngine, E | Err | EngineError, R | Services | ResourceId>;

  function local<S extends Worker.Source<Procedure>, Id, Err, Services>(
    source: S & (Worker.AnyWorker<Err, Services> | { layer: Layer.Layer<Id, Err, Services> }),
    protocol?: Layer.Layer<RpcClient.Protocol, Err, Services>,
  ) {
    const worker = Worker.from(source);
    const rpcs = worker[Worker.Rpcs];

    const client = protocol
      ? RpcClient.make(rpcs, { flatten: true })
      : // A defect in one handler must not end the other physical calls this client is running.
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
    ).pipe(Layer.provide([protocol ?? worker[Worker.Handlers], Layer.fresh(storage)]));

    return Worker.Rpcs in source ? Engine : source.layer.pipe(Layer.provide(Engine));
  }

  return local;
}

export const Entry = Symbol.for("@tractorbeam/pipelines/LocalPipelineEngine/Entry");

export type Queries = Readonly<
  Record<
    string,
    | Query<Fields>
    | {
        readonly parameters: readonly string[];
        readonly decode: (values: unknown) => Effect.Effect<Query<Fields>, Schema.SchemaError>;
      }
  >
>;

/**
 * Runs a program against one pipeline with everything it needs: `storage` holds
 * the pipeline's state, and `providers` supplies the services that its functions,
 * outboxes and the program use.
 *
 * Returns an ordinary Effect. Nothing starts until you run it: each run opens the
 * storage, providers and engine, then closes them when the program ends. Export it as the default from `tractorbeam.run.ts` for
 * `tractorbeam run`, or run it yourself.
 */
export function run<P extends Worker.Implemented, Id, StorageError, ProvidersError, A, E, R>(
  pipeline: P &
    Context.Key<Id, Pipeline.Service> &
    Required<Pipeline.Members> & {
      readonly id: string;
      layer: Layer.Layer<Id, EngineError, PipelineEngine.PipelineEngine>;
    },
  options: {
    readonly storage: Layer.Layer<SqlClient.SqlClient, StorageError>;
    readonly queries?: Queries;
    // Inferring from the pipeline and program alone reports a missing service here.
    readonly providers: Layer.Layer<
      NoInfer<Worker.LocalRequirements<P> | Exclude<R, Id>>,
      ProvidersError
    >;
  },
  program: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | EngineError | SqlError.SqlError | StorageError | ProvidersError> {
  // Only the engine sees `storage`, so a function can use a SqlClient of its own.
  const engine = withStorage(StorageLayer.pipe(Layer.provide(options.storage)))(pipeline);
  const Live = Layer.provideMerge(engine, options.providers);

  // TypeScript can't subtract generic services. The options above require each one.
  /* oxlint-disable effecttsgo/strict-effect-provide -- Each command is a separate application entry point. */
  const application = Effect.provide(program, Live) as Effect.Effect<
    A,
    E | Layer.Error<typeof Live>
  >;

  // Each CLI command runs only its own effect. Planning never provides the live engine.
  return Object.assign(application, {
    [Entry]: {
      queries: options.queries ?? {},
      plan: (query?: Query<Fields>) =>
        Effect.provide(Preview.plan(pipeline, query), options.storage),
      inspect: Effect.provide(Preview.inspect(pipeline), options.storage),
      query: (query: Query<Fields>) =>
        Effect.provide(
          Effect.flatMap(Effect.service(pipeline), (service) => service.evaluate(query)),
          Live,
        ),
    },
  });
  /* oxlint-enable effecttsgo/strict-effect-provide */
}

/** @internal */
export const layerAssignments = <S extends Worker.Source<Procedure>>(source: S) =>
  make(source).pipe(
    Effect.map(({ engine, layer }) =>
      Layer.merge(layer, Layer.succeed(PipelineEngine.PipelineEngine, engine)),
    ),
    Layer.unwrap,
  );

const longestReady = Order.mapInput(
  Order.Number,
  ({ row }: { readonly row: { readonly readyAt: number } }) => row.readyAt,
);

type Registered = Effect.Success<ReturnType<typeof LocalPipeline.make>>;

function payload(physicalCallId: string, batch: Arr.NonEmptyReadonlyArray<PhysicalCall.Attempt>) {
  const results = batch.find(({ results }) => results !== undefined)?.results;

  if (results && batch.length !== 1) {
    return Effect.fail(Rejected.make({ reason: "InvalidBatch" }));
  }

  return Effect.succeed({
    physicalCallId,
    attempts: Arr.map(batch, ({ logicalCallId, attempt }) => ({ logicalCallId, attempt })),
    inputs: Arr.map(batch, ({ input }) => input),
    ...(results && { results }),
  });
}

// A defect reaches the caller as the cause of an EngineError.
function failure(cause: Cause.Cause<EngineError>) {
  const error = Cause.squash(cause);
  return Schema.is(EngineError)(error) ? error : EngineError.make({ cause: error });
}

// Both direct placements invoke an already authorized physical call. RpcTest skips wire codecs.
function makeInvoker<R extends Rpc.Any>(
  typed: RpcClient.RpcClient.Flat<R, RpcClientError.RpcClientError>,
) {
  const client = typed as unknown as RpcClient.RpcClient.Flat<
    PhysicalRpc,
    RpcClientError.RpcClientError
  >;

  return Effect.fnUntraced(function* (rpc: PhysicalRpc, input: Rpc.Payload<PhysicalRpc>) {
    const { timeout } = Context.get(rpc.annotations, Requirements);

    const reply = client(rpc._tag, input).pipe(
      Effect.flatMap(Schema.decodeEffect(rpc.successSchema)),
      Effect.filterOrFail(
        (replies) => replies.length === input.inputs.length,
        () => Rejected.make({ reason: "WrongResultCount" }),
      ),
      Effect.catchTag("RpcClientError", (error) =>
        lostReply(error) ? Effect.undefined : Effect.fail(error),
      ),
      EngineError.refail,
    );

    const fiber = yield* Effect.forkChild(
      timeout === undefined
        ? reply
        : reply.pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.undefined })),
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

  const storage = yield* Storage.Storage;
  const observers = yield* Observers;

  const assignments = yield* Assignments.make(
    new Map([...worker[Worker.Resources].values()].flat().map(({ key, schema }) => [key, schema])),
  );

  const scope = yield* Effect.scope;
  const pipelines = new Map<string, Registered>();

  const lookup = (tag: string): Effect.Effect<Procedure> => {
    const rpc = group.requests.get(tag);
    return rpc
      ? Effect.succeed(rpc)
      : Effect.die(`Missing implementation for function or outbox: ${tag}`);
  };

  const budgets = yield* resourceBudgets(
    storage,
    assignments.charges,
    worker[Worker.Resources],
    // A grant holds capacity while its physical call runs. So does any lease whose pipeline hasn't
    // registered.
    Effect.gen(function* () {
      const unopened = yield* assignments.listUnopenedLeases([...pipelines.keys()]);

      const running = yield* Effect.forEach(
        pipelines.values(),
        (pipeline) => pipeline.listRunningPhysicalCalls,
        { concurrency: 1 },
      );

      return [...unopened, ...running.flat()].map(({ physicalCallId }) => physicalCallId);
    }),
  );

  let { nextGrant } = assignments;

  const permit = yield* Semaphore.make(1);
  const stopped = Deferred.makeUnsafe<never, EngineError>();

  // Waiting is interruptible. Once admitted, prepare, persist and publish together.
  const exclusive = <A, E>(work: Effect.Effect<A, E>) =>
    work.pipe(Effect.uninterruptible, permit.withPermits(1));

  const stop = (cause: Cause.Cause<EngineError>) =>
    Deferred.fail(stopped, EngineError.make({ cause }));

  const revision = yield* LocalPipeline.revision;
  const latest = SubscriptionRef.get(revision);
  const wake = LocalPipeline.notify(revision);

  // Every attempt that can start now, longest ready first, and those whose demand
  // can't be read.
  const queue = Effect.fnUntraced(function* (now: number) {
    const items: Item[] = [];
    const refused = new Map<Omit<Item, "demands">, EngineError>();

    const waiting = yield* Effect.forEach(
      pipelines,
      ([name, pipeline]) =>
        Effect.map(pipeline.listReady(now), (rows) => rows.map((row) => ({ name, pipeline, row }))),
      { concurrency: 1 },
    );

    // Attempts that became ready together start in the order their pipeline created them,
    // grouped by function so that they can share a batch. The sort keeps that order.
    for (const { name, pipeline, row } of Arr.sort(waiting.flat(), longestReady)) {
      const rpc = yield* lookup(row.functionId);
      const attempt = yield* pipeline.attempt(row);
      const demands = yield* Effect.result(budgets.prepare(row.functionId, attempt.input));

      if (Result.isFailure(demands)) {
        refused.set({ pipeline: name, rpc, attempt }, EngineError.make({ cause: demands.failure }));
      } else {
        items.push({ pipeline: name, rpc, attempt, demands: demands.success });
      }
    }

    return { items, refused };
  });

  const nextDue = Effect.fnUntraced(function* (now: number) {
    const times = yield* Effect.forEach(
      pipelines.values(),
      (pipeline) => pipeline.getNextDueTime(now),
      { concurrency: 1 },
    );

    return Math.min(...times.map((at) => at ?? Infinity));
  });

  // Whether these members of one batch can all still start.
  const waits = (batch: readonly Omit<Item, "demands">[]) =>
    pipelines.get(batch[0]!.pipeline)!.canStart(batch.map(({ attempt }) => attempt));

  // Records logical calls that can't start as `Stopped`.
  const halt = Effect.fnUntraced(function* (
    batch: readonly Omit<Item, "demands">[],
    error: EngineError,
  ) {
    if (yield* waits(batch)) {
      const ids = batch.map(({ attempt }) => attempt.logicalCallId);
      yield* pipelines.get(batch[0]!.pipeline)!.stop(ids, error);
    }
  });

  const wait = Effect.fnUntraced(function* (seen: number, deadline: number) {
    const delay = deadline - (yield* Clock.currentTimeMillis);

    if (delay > 0) {
      const signal = LocalPipeline.changed(revision, seen);
      yield* Number.isFinite(delay) ? Effect.timeoutOption(signal, delay) : signal;
    }
  });

  const settleLeased = Effect.fnUntraced(function* (
    lease: Lease,
    outcome: PhysicalCall.Outcome,
    at: number,
    exit?: Schema.Json,
  ) {
    const pipeline = pipelines.get(lease.pipeline);
    const physicalCall = pipeline && (yield* pipeline.find(lease.physicalCallId));

    if (!pipeline || !physicalCall) {
      if (exit !== undefined) {
        return yield* Effect.die("Missing running physical call for a live report");
      }

      yield* assignments.release(lease);
      return yield* wake;
    }

    yield* pipeline.settle(physicalCall, outcome, at, { lease, exit });
  });

  const expire = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    const next = yield* assignments.nextExpiry;

    if (now < next) {
      return next;
    }

    for (const lease of yield* assignments.expired(now)) {
      yield* settleLeased(lease, PhysicalCall.Outcome.Unknown(), lease.expires);
    }

    return yield* assignments.nextExpiry;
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

  const acquire = Effect.fnUntraced(function* <A>(
    prepare: (
      item: Item,
      request: Effect.Success<ReturnType<typeof payload>>,
    ) => Effect.Effect<
      (running: PhysicalCall.Running, grant: number, at: number) => { lease?: Lease; value: A },
      Schema.SchemaError
    >,
  ) {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      const seen = yield* latest;
      const { items, refused } = yield* queue(now);
      let deadline = Infinity;

      const weigh = Effect.fnUntraced(function* (
        batch: Arr.NonEmptyReadonlyArray<Item>,
        at: number,
      ) {
        const evaluation = yield* budgets.weigh(items, batch, at);

        if (evaluation.status === "waiting") {
          deadline = Math.min(deadline, evaluation.recheckAt ?? Infinity);
        } else if (evaluation.status === "impossible" && batch.length === 1) {
          const [{ rpc, attempt }] = batch;
          const { logicalCallId } = attempt;
          const cause = Unschedulable.make({ tag: rpc._tag, logicalCallId });
          refused.set(batch[0], EngineError.make({ cause }));
        }

        return evaluation;
      });

      const batch = refused.size
        ? undefined
        : yield* fifo(items, (selected) => weigh(selected, now));

      if (batch && !refused.size) {
        const attempts = Arr.map(batch, ({ attempt }) => attempt);
        const physicalCallId = SecureRandom.uuidV4Unsafe();

        const encoded = yield* Effect.result(
          Effect.flatMap(payload(physicalCallId, attempts), (request) =>
            prepare(batch[0], request),
          ),
        );

        const granted = yield* exclusive(
          Effect.gen(function* () {
            const at = yield* Clock.currentTimeMillis;

            // Something changed since the queue was read. It may have spent what
            // this batch needs, or started or dropped one of its attempts.
            if (seen !== (yield* latest) && (batch[0].demands.size > 0 || !(yield* waits(batch)))) {
              return;
            }

            if (Result.isFailure(encoded)) {
              yield* halt(batch, EngineError.make({ cause: encoded.failure }));
              return;
            }

            const evaluation = yield* weigh(batch, at);

            if (evaluation.status !== "ready") {
              // The selected batch lost eligibility. Another may be ready now.
              return;
            }

            const grant = nextGrant++;
            const { pipeline, rpc } = batch[0];
            const running = PhysicalCall.running(rpc._tag, physicalCallId, at, attempts);
            const { lease, value } = encoded.success(running, grant, at);
            const charges = budgets.charge(batch, physicalCallId, grant, at);

            const started = yield* Effect.result(
              pipelines.get(pipeline)!.start(running, { lease, charges }),
            );

            if (Result.isFailure(started)) {
              yield* halt(batch, started.failure);
              return;
            }

            return value;
          }),
        );

        if (granted) {
          return granted;
        }

        continue;
      }

      if (refused.size) {
        yield* exclusive(
          Effect.forEach(refused, ([item, error]) => halt([item], error), {
            concurrency: 1,
            discard: true,
          }),
        );

        continue;
      }

      const dueAt = yield* nextDue(now);
      yield* wait(seen, Math.min(deadline, dueAt));
    }
  }, EngineError.refail);

  // The engine can't go on without its storage or after a defect in selection.
  const orStop = <A>(work: Effect.Effect<A, EngineError>) =>
    work.pipe(
      Effect.onErrorIf((cause) => !Cause.hasInterruptsOnly(cause), stop),
      Effect.orDie,
    );

  const acquireLease = acquire(({ rpc, pipeline, attempt }, request) =>
    Effect.map(
      Schema.encodeEffect(Schema.toCodecJson(rpc.payloadSchema))(request),
      (payload) =>
        ({ physicalCallId }, grant, at) => {
          const { timeout } = Context.get(rpc.annotations, Requirements);

          const lease = Assignments.issue(
            pipeline,
            physicalCallId,
            grant,
            at,
            Duration.toMillis(timeout ?? Duration.infinity),
          );

          return {
            lease,
            value: {
              token: lease.token,
              renewAfterMs: Assignments.renewAfterMs,
              tag: rpc._tag,
              payload,
              ...(attempt.trace && { parent: attempt.trace }),
            },
          };
        },
    ),
  );

  const layer = Control.toLayer({
    Acquire: () => orStop(acquireLease),
    Renew: Effect.fnUntraced(function* ({ token }) {
      const now = yield* Clock.currentTimeMillis;

      yield* assignments.renew(token, now);
      yield* wake;
    }, exclusive),
    Complete: Effect.fnUntraced(function* ({ token, exit }) {
      while (true) {
        const seen = yield* latest;
        const receivedAt = yield* Clock.currentTimeMillis;
        const lease = yield* assignments.report(token, exit, receivedAt);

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
        } else if (reply.value.length !== physicalCall.attempts.length) {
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
            const current = yield* assignments.report(token, exit, now);

            if (current) {
              yield* settleLeased(current, outcome, now, exit).pipe(Effect.orDie);
            }
          }),
        );
      }
    }),
  });

  const selector = yield* Semaphore.make(1);

  const startDirect = acquire(({ pipeline, rpc }, request) =>
    Effect.map(
      Schema.decodeEffect(Schema.toType(rpc.payloadSchema))(request),
      (input) => (running) => ({
        value: { registered: pipelines.get(pipeline)!, running, rpc, input },
      }),
    ),
  ).pipe(selector.withPermits(1));

  const direct = (invoke: ReturnType<typeof makeInvoker>) =>
    Effect.gen(function* () {
      while (true) {
        const { registered, running, rpc, input } = yield* orStop(startDirect);

        const outcome = yield* invoke(rpc, input);

        yield* Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => registered.settle(running, outcome, now)),
          exclusive,
          orStop,
        );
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
        const { batch } = Context.get(rpc.annotations, Requirements);

        if (batch && (!Number.isSafeInteger(batch.maxSize) || batch.maxSize < 1)) {
          return yield* Effect.die(`Invalid batch size: ${procedure.id}`);
        }

        procedures.set(procedure.id, rpc);
      }

      const registered = yield* LocalPipeline.make(pipeline, {
        storage,
        assignments,
        observers,
        scope,
        exclusive,
        wake,
        stopped: Deferred.await(stopped),
        retry: (id) => Context.get(procedures.get(id)!.annotations, Requirements).retry,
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
