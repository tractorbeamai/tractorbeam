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
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { Database } from "../database/database.ts";
import * as SqlDatabase from "../database/sqlite/database.ts";
import { EngineError } from "../engineError.ts";
import * as PhysicalCall from "../execution/physicalCall.ts";
import * as Work from "../execution/work.ts";
import { Requirements } from "../fn.ts";
import { type PhysicalRpc, Rejected, type Procedure } from "../physicalRpc.ts";
import * as PipelineEngine from "../pipelineEngine.ts";
import { Observers } from "../pipelineReport.ts";
import * as Preview from "../preview.ts";
import type { Fields, Query } from "../query.ts";
import * as RegisteredPipeline from "../registeredPipeline.ts";
import type * as Pipeline from "../registration/pipeline.ts";
import * as Revision from "../revision.ts";
import * as ResourceBudgets from "../scheduling/resourceBudgets.ts";
import * as Scheduler from "../scheduling/scheduler.ts";
import { project } from "../value.ts";
import * as Worker from "../worker.ts";
import { Control, exitCodec, InvalidCompletion } from "../workerProtocol.ts";
import * as Assignments from "./assignments.ts";

// An attempt that can start now.
type Item = ResourceBudgets.Demand & { rpc: Procedure; call: PhysicalCall.Attempt };

export class Unschedulable extends Schema.TaggedError<Unschedulable>(
  "@tractorbeam/pipelines/internal/assignments/Unschedulable",
)("Unschedulable", { tag: Schema.String, logicalCallId: Schema.String }) {}

const DatabaseLayer = SqlDatabase.layer.pipe(
  Layer.catchTag("DatabaseError", (cause) =>
    Layer.effectContext<Database, EngineError, never>(EngineError.make({ cause })),
  ),
);

export const layerSql = withDatabase(DatabaseLayer);

function withDatabase<E, R>(database: Layer.Layer<Database, E, R>) {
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
    ).pipe(Layer.provide([protocol ?? worker[Worker.Handlers], Layer.fresh(database)]));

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
  const engine = withDatabase(DatabaseLayer.pipe(Layer.provide(options.storage)))(pipeline);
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

type Registered = Effect.Success<ReturnType<typeof RegisteredPipeline.make>>;

function payload(physicalCallId: string, calls: Arr.NonEmptyReadonlyArray<PhysicalCall.Attempt>) {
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

  const db = yield* Database;
  const observers = yield* Observers;

  const assignments = yield* Assignments.make(
    new Map([...worker[Worker.Resources].values()].flat().map(({ key, schema }) => [key, schema])),
  );

  const scope = yield* Effect.scope;
  const scheduler = yield* Scheduler.Scheduler;
  const pipelines = new Map<string, Registered>();

  // The work of each pipeline that can have any.
  const works = () =>
    [...pipelines.values()].flatMap(({ plan, work }) =>
      plan.functions.length || plan.outboxes.length ? [work] : [],
    );

  const awaited = () =>
    Work.ids(
      "awaited",
      [...pipelines.values()].flatMap((pipeline) => [...pipeline.awaited()]),
    );

  const lookup = (tag: string): Effect.Effect<Procedure> => {
    const rpc = group.requests.get(tag);
    return rpc
      ? Effect.succeed(rpc)
      : Effect.die(`Missing implementation for function or outbox: ${tag}`);
  };

  const budgets = yield* ResourceBudgets.make(
    db,
    assignments,
    worker[Worker.Resources],
    // A grant holds capacity while its call runs.
    () => Assignments.holders(pipelines),
  );

  let { nextGrant } = assignments;

  const permit = yield* Semaphore.make(1);
  const stopped = Deferred.makeUnsafe<never, EngineError>();

  // Waiting is interruptible. Once admitted, prepare, persist and publish together.
  const exclusive = <A, E>(work: Effect.Effect<A, E>) =>
    work.pipe(Effect.uninterruptible, permit.withPermits(1));

  const stop = (cause: Cause.Cause<EngineError>) =>
    Deferred.fail(stopped, EngineError.make({ cause }));

  const revision = yield* Revision.make;
  const latest = SubscriptionRef.get(revision);
  const wake = Revision.advance(revision);

  // Every attempt that can start now, longest ready first, and the calls whose demand
  // can't be read.
  const queue = Effect.fnUntraced(function* (now: number) {
    const items: Item[] = [];
    const refused = new Map<Omit<Item, "demands">, EngineError>();
    const active = works();

    if (!active.length) {
      return { items, refused };
    }

    // Calls that became ready together start in the order their pipeline created
    // them, grouped by function so that they can share a batch.
    const rows = yield* db.rows(
      Work.queue(active, awaited(), now).source,
      "readyAt",
      "place",
      "first",
      "sequence",
    );

    for (const row of rows) {
      const { pipeline, functionId } = row;
      const rpc = yield* lookup(functionId);
      const call = yield* pipelines.get(pipeline)!.attempt(row);
      const demands = yield* Effect.result(budgets.prepare(functionId, call.input));

      if (Result.isFailure(demands)) {
        refused.set({ pipeline, rpc, call }, EngineError.make({ cause: demands.failure }));
      } else {
        items.push({ pipeline, rpc, call, demands: demands.success });
      }
    }

    return { items, refused };
  });

  const nextDue = Effect.fnUntraced(function* (now: number) {
    const active = works();
    const [next] = active.length ? yield* db.rows(Work.next(active, now).source) : [];
    return next?.at ?? Infinity;
  });

  // Whether these members of one batch can all still start.
  const waits = (batch: readonly Omit<Item, "demands">[]) =>
    pipelines.get(batch[0]!.pipeline)!.canStart(batch.map(({ call }) => call));

  // Records calls that can't start as `Stopped`.
  const halt = Effect.fnUntraced(function* (
    batch: readonly Omit<Item, "demands">[],
    error: EngineError,
  ) {
    if (yield* waits(batch)) {
      const ids = batch.map(({ call }) => call.logicalCallId);
      const { pipeline, rpc } = batch[0]!;
      yield* pipelines.get(pipeline)!.stop(rpc._tag, ids, error);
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
    lease: Assignments.Lease,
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
      (
        running: PhysicalCall.Running,
        grant: number,
        at: number,
      ) => { lease?: Assignments.Lease; value: A },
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
          const [{ rpc, call }] = batch;
          const { logicalCallId } = call;
          const cause = Unschedulable.make({ tag: rpc._tag, logicalCallId });
          refused.set(batch[0], EngineError.make({ cause }));
        }

        return evaluation;
      });

      const entries = new Map(
        items.map(({ pipeline, rpc, call }, id): [number, Scheduler.Computation] => {
          const { batch } = Context.get(rpc.annotations, Requirements);
          const key = batch?.key ? project(call.input, batch.key) : [];
          return [id, { id, maxSize: batch?.maxSize ?? 1, batchKey: [pipeline, rpc._tag, ...key] }];
        }),
      );

      const members = (candidate: Scheduler.Candidate) => {
        Scheduler.validate(entries, candidate);
        return Arr.map(candidate.calls, (id) => items[id]!);
      };

      const selected =
        items.length && !refused.size
          ? yield* scheduler.select({
              now,
              pending: [...entries.values()],
              evaluate: (candidate) =>
                Effect.suspend(() => weigh(members(candidate), now)).pipe(Effect.orDie),
            })
          : undefined;

      if (selected && !refused.size) {
        const batch = members(selected);
        const calls = Arr.map(batch, ({ call }) => call);
        const physicalCallId = SecureRandom.uuidV4Unsafe();

        const encoded = yield* Effect.result(
          Effect.flatMap(payload(physicalCallId, calls), (request) => prepare(batch[0], request)),
        );

        const granted = yield* exclusive(
          Effect.gen(function* () {
            const at = yield* Clock.currentTimeMillis;

            // Something changed since the queue was read. It may have spent what
            // this batch needs, or started or dropped one of its calls.
            if (seen !== (yield* latest) && (batch[0].demands.size > 0 || !(yield* waits(batch)))) {
              return;
            }

            if (Result.isFailure(encoded)) {
              yield* halt(batch, EngineError.make({ cause: encoded.failure }));
              return;
            }

            const evaluation = yield* weigh(batch, at);

            if (evaluation.status !== "ready") {
              // If the batch was ready when selected, another may be ready now.
              const before = at === now ? evaluation : yield* budgets.weigh(items, batch, now);
              return before.status === "ready" ? undefined : null;
            }

            const grant = nextGrant++;
            const { pipeline, rpc } = batch[0];
            const running = PhysicalCall.running(rpc._tag, physicalCallId, at, calls);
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

        if (granted === undefined) {
          continue;
        }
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

  const acquireLease = acquire(({ rpc, pipeline, call }, request) =>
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
              ...(call.trace && { parent: call.trace }),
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

      const registered = yield* RegisteredPipeline.make(pipeline, {
        db,
        assignments,
        observers,
        scope,
        exclusive,
        wake,
        stopped: Deferred.await(stopped),
        place: pipelines.size,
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
