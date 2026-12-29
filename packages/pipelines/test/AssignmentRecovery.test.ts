import { expect, it } from "@effect/vitest";
import {
  Fn,
  Inbox,
  LocalPipelineEngine,
  Pipeline,
  PipelineEngine,
  Query,
  Resource,
  View,
  Worker,
} from "@tractorbeam/pipelines";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { layerAssignments } from "../src/internal/local/engine.ts";
import * as Storage from "../src/internal/storage/storage.ts";
import { Rejected, Control, exitCodec, StaleAssignment } from "../src/internal/worker/protocol.ts";
import { RpcId } from "../src/internal/worker/worker.ts";
import { Sql } from "./sqlite.ts";

const quota = Resource.make("Quota", { usage: Schema.Struct({ pages: Schema.Int }) });

const jobs = Inbox.make("Jobs", {
  schema: Schema.Struct({ id: Schema.Int }),
  key: (row) => String(row.id),
});

const echo = Fn.make("Echo", {
  input: Schema.Int,
  output: Schema.Int,
  resources: [quota],
  retry: { maxAttempts: 2 },
  run: Effect.succeed,
});

const results = View.make("Results", {
  query: Query.from(jobs).select((row) => ({ id: echo.call(row.id) })),
});

const pipeline = Pipeline.make("Queued", {
  inboxes: [jobs],
  functions: [echo],
  resources: [quota],
  views: [results],
  outboxes: [],
});

const physicalCalls = Query.from(echo.physicalCalls).select((row) => row);
const encode = Schema.encodeEffect(exitCodec(echo.Live[RpcId]));

const reply = (value: number) =>
  encode(Exit.succeed({ replies: [Result.succeed(value)], usage: [] }));

const connect = (storage: typeof Storage.layer) =>
  Effect.gen(function* () {
    const Engine = pipeline.layer.pipe(
      Layer.provideMerge(layerAssignments(Worker.make(echo))),
      Layer.provide(storage),
    );

    const services = yield* Layer.build(Engine);
    const service = Context.get(services, pipeline);

    const client = yield* RpcTest.makeClient(Control).pipe(Effect.provideContext(services));

    return { service, client };
  }).pipe(Effect.provide(quota.layer(Resource.maxConcurrency(1), Resource.maxRequests(1, 80_000))));

const open = connect(Storage.layer);

it.effect("interrupting an inbox waiter leaves the worker free to renew and publish", () =>
  Effect.gen(function* () {
    const { service, client } = yield* open;

    const waiter = yield* service.evaluate(jobs.insert([{ id: 7 }])).pipe(Effect.forkChild);

    const grant = yield* client.Acquire();
    yield* Fiber.interrupt(waiter);

    const { physicalCallId, members } = yield* Schema.decodeEffect(
      Schema.toCodecJson(echo.Live[RpcId].payloadSchema),
    )(grant.payload);

    const running = yield* service.evaluate(physicalCalls);

    expect(running).toMatchObject([
      {
        physicalCallId,
        status: { _tag: "Running" },
        members: [{ ...members[0], result: Option.none() }],
      },
    ]);

    yield* TestClock.adjust(10_000);
    yield* client.Renew(grant);
    yield* TestClock.adjust(20_000);
    yield* client.Complete({ token: grant.token, exit: yield* reply(7) });
    const completed = yield* service.evaluate(physicalCalls);

    expect(completed).toMatchObject([
      {
        physicalCallId,
        status: { _tag: "Completed" },
        members: [{ ...members[0], result: Option.some(Result.succeed(7)) }],
      },
    ]);

    const snapshot = yield* service.snapshot(results);
    expect(snapshot).toEqual([{ id: 7 }]);
    const stale = yield* Effect.flip(client.Renew(grant));
    expect(stale).toEqual(StaleAssignment.make());
  }).pipe(Effect.scoped, Effect.provide(Sql)),
);

const acquire = Effect.gen(function* () {
  const { service, client } = yield* open;
  yield* service.evaluate(jobs.insert([{ id: 7 }]), { wait: false }).pipe(Effect.asVoid);
  const grant = yield* client.Acquire();
  yield* TestClock.adjust(10_000);
  return grant;
}).pipe(Effect.scoped);

it.effect("a changed request schema cannot silently reset stored charges", () =>
  Effect.gen(function* () {
    yield* acquire;
    const changed = Resource.make("Quota", { request: Schema.Struct({ tokens: Schema.Int }) });

    const consume = Fn.make("Consume", {
      input: Schema.Struct({ tokens: Schema.Int }),
      output: Schema.Int,
      resources: [changed],
      run: ({ tokens }) => Effect.succeed(tokens),
    });

    const error = yield* layerAssignments(Worker.make(consume)).pipe(
      Layer.provide(Storage.layer),
      Layer.build,
      Effect.provide(changed.layer(Resource.maxConcurrency(1))),
      Effect.flip,
    );

    expect(error).toMatchObject({ _tag: "EngineError", cause: { _tag: "StorageError" } });
  }).pipe(Effect.scoped, Effect.provide(Sql)),
);

it.effect("a failed start commits neither the attempt nor the charge and sends nothing", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* Effect.gen(function* () {
      const { service, client } = yield* open;

      yield* sql`CREATE TRIGGER reject_start BEFORE INSERT ON ${sql(`tb_charges/${quota.key}`)}
        BEGIN SELECT RAISE(ABORT, 'start failed'); END`;

      const waiting = yield* client.Acquire().pipe(Effect.forkChild);
      const failed = yield* Effect.flip(service.evaluate(jobs.insert([{ id: 7 }])));
      expect(failed._tag).toBe("EngineError");
      expect(waiting.pollUnsafe()).toBeUndefined();
      const history = yield* service.evaluate(physicalCalls);
      expect(history).toEqual([]);
      yield* sql`DROP TRIGGER reject_start`;
    }).pipe(Effect.scoped);

    const { service, client } = yield* open;
    const grant = yield* client.Acquire();
    yield* client.Complete({ token: grant.token, exit: yield* reply(7) });
    const history = yield* service.evaluate(physicalCalls);
    expect(history).toMatchObject([{ status: { _tag: "Completed" }, members: [{ attempt: 1 }] }]);
  }).pipe(Effect.scoped, Effect.provide(Sql)),
);

it.effect("a start that storage can't even record as stopped fails the wait", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { service, client } = yield* open;

    const evaluation = yield* service.evaluate(jobs.insert([{ id: 7 }]), {
      wait: false,
    });

    yield* sql`CREATE TRIGGER reject_all BEFORE INSERT ON tb_commit
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`;

    yield* client.Acquire().pipe(Effect.exit, Effect.forkChild);
    const failed = yield* Effect.flip(evaluation);
    expect(failed._tag).toBe("EngineError");
  }).pipe(Effect.scoped, Effect.provide(Sql)),
);

it.effect("after receipt rollback and restart only the committed reply can replay", () =>
  Effect.gen(function* () {
    const grant = yield* acquire;
    const usage = Query.from(quota.usage).select((row) => row);

    const exit = yield* encode(
      Exit.succeed({
        replies: [Result.succeed(7)],
        usage: [{ resource: "Quota", amount: { pages: 12 } }],
      }),
    );

    const completion = { token: grant.token, exit };
    const sql = yield* SqlClient.SqlClient;

    yield* Effect.gen(function* () {
      const { service, client } = yield* open;

      yield* sql`CREATE TRIGGER reject_receipt BEFORE INSERT ON ${sql("tb_reports")}
        BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`;

      const attempt = yield* Effect.exit(client.Complete(completion));
      expect(Exit.isFailure(attempt)).toBe(true);
      const before = yield* service.snapshot(results);
      expect(before).toEqual([]);
      const uncommitted = yield* service.evaluate(usage);
      expect(uncommitted).toEqual([]);
      yield* sql`DROP TRIGGER reject_receipt`;
    }).pipe(Effect.scoped);

    yield* Effect.gen(function* () {
      const { service, client } = yield* open;
      yield* client.Renew(grant);
      yield* TestClock.adjust(21_000);
      yield* client.Complete(completion);
      yield* service.evaluate(jobs.insert([{ id: 7 }]));
    }).pipe(Effect.scoped);

    const { service, client } = yield* open;
    yield* client.Complete(structuredClone(completion));

    const conflict = yield* Effect.flip(
      client.Complete({ token: grant.token, exit: yield* reply(8) }),
    );

    expect(conflict).toEqual(StaleAssignment.make());
    const after = yield* service.snapshot(results);
    expect(after).toEqual([{ id: 7 }]);
    const calls = yield* service.evaluate(physicalCalls);
    expect(calls).toMatchObject([{ status: { _tag: "Completed" }, members: [{ attempt: 1 }] }]);

    const committed = yield* service.evaluate(usage);

    expect(committed).toEqual([
      {
        physicalCallId: calls[0]!.physicalCallId,
        functionId: "Echo",
        sequence: 0,
        amount: { pages: 12 },
      },
    ]);
  }).pipe(Effect.scoped, Effect.provide(Sql)),
);

it.effect("an unopened pipeline holds its slot and can renew before registration", () =>
  Effect.gen(function* () {
    const first = yield* acquire;

    const other = Pipeline.make("Other", {
      inboxes: [jobs],
      functions: [echo],
      resources: [quota],
      views: [results],
      outboxes: [],
    });

    const host = yield* layerAssignments(Worker.make(echo)).pipe(
      Layer.provide(Storage.layer),
      Layer.build,
      Effect.provide(quota.layer(Resource.maxConcurrency(1))),
    );

    const client = yield* RpcTest.makeClient(Control).pipe(Effect.provideContext(host));
    const services = yield* Layer.build(other.layer).pipe(Effect.provideContext(host));
    const service = Context.get(services, other);
    const done = yield* service.evaluate(jobs.insert([{ id: 8 }]), { wait: false });
    const waiting = yield* client.Acquire().pipe(Effect.forkChild);
    yield* client.Renew(first);
    yield* TestClock.adjust(21_000);
    expect(waiting.pollUnsafe()).toBeUndefined();
    const completion = { token: first.token, exit: yield* reply(7) };
    const reporting = yield* client.Complete(completion).pipe(Effect.forkChild);
    yield* TestClock.adjust(1);
    expect(reporting.pollUnsafe()).toBeUndefined();
    const owner = yield* Layer.build(pipeline.layer).pipe(Effect.provideContext(host));
    yield* Fiber.join(reporting);
    const second = yield* Fiber.join(waiting);
    yield* client.Complete({ token: second.token, exit: yield* reply(8) });
    yield* done;
    const original = yield* Context.get(owner, pipeline).snapshot(results);
    const competing = yield* service.snapshot(results);
    expect(original).toEqual([{ id: 7 }]);
    expect(competing).toEqual([{ id: 8 }]);
  }).pipe(Effect.scoped, Effect.provide(Sql)),
);

it.effect("an expired lease frees its own slot, not those of calls the engine runs itself", () =>
  Effect.gen(function* () {
    yield* acquire;
    const Block = Fn.make("Block", { input: Schema.Int, output: Schema.Int });
    let running = 0;

    const Live = Block.toLayer({
      resources: [quota],
      run: () =>
        Effect.andThen(
          Effect.sync(() => running++),
          Effect.never,
        ),
    });

    const blocked = Pipeline.make("Blocked", {
      inboxes: [jobs],
      functions: [Block],
      resources: [quota],
      views: [
        View.make("Blocks", {
          query: Query.from(jobs).select((row) => ({ id: Block.call(row.id) })),
        }),
      ],
    });

    const services = yield* blocked.layer.pipe(
      Layer.provide(LocalPipelineEngine.layerSql(Worker.make(Live))),
      Layer.build,
      Effect.provide(quota.layer(Resource.maxConcurrency(2))),
    );

    yield* Context.get(services, blocked)
      .evaluate(jobs.insert([{ id: 1 }, { id: 2 }, { id: 3 }]), { wait: false })
      .pipe(Effect.asVoid);

    yield* TestClock.adjust(19_999);
    expect(running).toBe(1);
    yield* TestClock.adjust(1);
    expect(running).toBe(2);
  }).pipe(Effect.scoped, Effect.provide(Sql)),
);

it.effect(
  "a reconnected worker can report a protocol rejection without starting another attempt",
  () =>
    Effect.gen(function* () {
      const grant = yield* acquire;
      const { service, client } = yield* open;
      const exit = yield* Rejected.make({ reason: "InvalidBatch" }).pipe(Exit.fail, encode);
      yield* client.Complete({ token: grant.token, exit });
      yield* client.Complete({ token: grant.token, exit });
      const failure = yield* Effect.flip(service.evaluate(jobs.insert([{ id: 7 }])));

      expect(failure).toMatchObject({
        reason: { _tag: "Stopped", reason: expect.stringContaining("InvalidBatch") },
      });

      yield* TestClock.adjust(80_000);
      const history = yield* service.evaluate(physicalCalls);

      expect(history).toMatchObject([
        {
          status: { _tag: "Rejected", reason: expect.stringContaining("InvalidBatch") },
          completedAt: Option.some(expect.anything()),
          members: [{ attempt: 1 }],
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Sql)),
);

it.effect("a report waiting for the writer loses authority at the exact lease deadline", () =>
  Effect.gen(function* () {
    const { token } = yield* acquire;
    const release = yield* Deferred.make<void>();
    const writing = yield* Deferred.make<void>();
    let opened = false;

    const Paused = Layer.effect(
      Storage.Storage,
      Effect.map(Storage.Storage, (storage) =>
        Storage.Storage.of({
          ...storage,
          transaction: (body) =>
            Effect.suspend(() =>
              opened
                ? Deferred.succeed(writing, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(storage.transaction(body)),
                  )
                : storage.transaction(body),
            ),
        }),
      ),
    ).pipe(Layer.provide(Storage.layer));

    const { service, client } = yield* connect(Paused);
    opened = true;
    yield* TestClock.adjust(19_999);
    const report = { token, exit: yield* reply(7) };

    const writer = yield* service.evaluate(jobs.insert([]), { wait: false }).pipe(Effect.forkChild);

    yield* Deferred.await(writing);
    const reporting = yield* client.Complete(report).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust(0);
    const beforeDeadline = reporting.pollUnsafe();
    yield* TestClock.adjust(1);
    yield* Deferred.succeed(release, undefined);
    expect(beforeDeadline).toBeUndefined();
    yield* Fiber.join(writer).pipe(Effect.asVoid);
    const error = yield* Fiber.join(reporting);
    expect(error).toEqual(StaleAssignment.make());
    yield* TestClock.adjust(0);
    const history = yield* service.evaluate(physicalCalls);

    expect(history).toMatchObject([
      { status: { _tag: "Indeterminate" }, members: [{ attempt: 1 }] },
    ]);

    const snapshot = yield* service.snapshot(results);
    expect(snapshot).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(Sql)),
);

it.effect("a lost worker's grant expires after restart without refunding its request", () =>
  Effect.gen(function* () {
    const first = yield* acquire;
    const { service, client } = yield* open;
    const waiting = yield* client.Acquire().pipe(Effect.forkChild);
    yield* TestClock.adjust(19_999);
    const running = yield* service.evaluate(physicalCalls);
    expect(running).toMatchObject([{ status: { _tag: "Running" } }]);
    yield* TestClock.adjust(1);
    const renewal = yield* Effect.flip(client.Renew(first));
    const expired = yield* service.evaluate(physicalCalls);
    expect(renewal).toEqual(StaleAssignment.make());
    expect(expired).toMatchObject([{ status: { _tag: "Indeterminate" } }]);

    yield* TestClock.adjust(49_999);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    const second = yield* Fiber.join(waiting);
    expect(second.token).not.toBe(first.token);
    const decode = Schema.decodeEffect(Schema.toCodecJson(echo.Live[RpcId].payloadSchema));
    const original = yield* decode(first.payload);
    const retry = yield* decode(second.payload);
    expect(retry.physicalCallId).not.toBe(original.physicalCallId);
    expect(retry.members).toEqual([{ ...original.members[0], attempt: 2 }]);

    const late = yield* Effect.flip(client.Complete({ token: first.token, exit: yield* reply(8) }));
    expect(late).toEqual(StaleAssignment.make());
    yield* client.Complete({ token: second.token, exit: yield* reply(7) });
    yield* service.evaluate(jobs.insert([{ id: 7 }]));
    const snapshot = yield* service.snapshot(results);
    expect(snapshot).toEqual([{ id: 7 }]);
  }).pipe(Effect.scoped, Effect.provide(Sql)),
);

it.effect("a batch leased before a redeploy keeps the children of every suspended member", () =>
  Effect.gen(function* () {
    const Child = Fn.make("Child", {
      input: Schema.Int,
      output: Schema.Int,
      run: Effect.succeed,
    });

    const Parent = Fn.make("Parent", { input: Schema.Int, output: Schema.Int });

    const Totals = View.make("Totals", {
      query: Query.from(jobs).select((row) => ({ id: row.id, total: Parent.call(row.id) })),
    });

    const Redeployed = Pipeline.make("Redeployed", {
      inboxes: [jobs],
      functions: [Parent, Child],
      views: [Totals],
    });

    const Batched = Parent.toLayer({
      batch: { maxSize: 2, maxWait: 0 },
      run: (inputs) => Effect.succeed(inputs.map((id) => Result.succeed(id))),
    });

    const Single = Parent.toLayer({ run: (id) => Child(id) });

    const deploy = Effect.fnUntraced(function* (parent: typeof Batched | typeof Single) {
      const Engine = Redeployed.layer.pipe(
        Layer.provideMerge(layerAssignments(Worker.make(parent, Child))),
        Layer.provide(Storage.layer),
      );

      const services = yield* Layer.build(Engine);
      const client = yield* RpcTest.makeClient(Control).pipe(Effect.provideContext(services));
      return { service: Context.get(services, Redeployed), client };
    });

    const grant = yield* Effect.gen(function* () {
      const { service, client } = yield* deploy(Batched);

      yield* service
        .evaluate(jobs.insert([{ id: 1 }, { id: 2 }]), { wait: false })
        .pipe(Effect.asVoid);

      return yield* client.Acquire();
    }).pipe(Effect.scoped);

    const { service, client } = yield* deploy(Single);

    const complete = Effect.fnUntraced(function* (token: string, replies: readonly unknown[]) {
      const exit = yield* Schema.encodeUnknownEffect(exitCodec(Parent[RpcId]))(
        Exit.succeed({ replies, usage: [] }),
      );

      yield* client.Complete({ token, exit });
    });

    yield* complete(grant.token, [
      Result.succeed(10),
      { _tag: "Suspended", requests: [{ functionId: "Child", input: 2 }] },
    ]);

    const child = yield* client.Acquire();
    expect(child).toMatchObject({ tag: "Child", payload: { inputs: [2] } });
    yield* complete(child.token, [Result.succeed(20)]);
    const parent = yield* client.Acquire();
    expect(parent).toMatchObject({ tag: "Parent", payload: { inputs: [2] } });
    yield* complete(parent.token, [Result.succeed(20)]);
    const rows = yield* service.snapshot(Totals);

    expect(rows).toEqual([
      { id: 1, total: 10 },
      { id: 2, total: 20 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(Sql)),
);

it.effect("a parent redeployed to take batches starts over beside new inputs", () =>
  Effect.gen(function* () {
    const Child = Fn.make("Child", {
      input: Schema.Int,
      output: Schema.Int,
      retry: { maxAttempts: 2 },
    });

    const Parent = Fn.make("Parent", { input: Schema.Int, output: Schema.Int });

    const Totals = View.make("Totals", {
      query: Query.from(jobs).select((row) => ({ id: row.id, total: Parent.call(row.id) })),
    });

    const redeployed = Pipeline.make("Redeployed", {
      inboxes: [jobs],
      functions: [Parent, Child],
      views: [Totals],
      resources: [quota],
    });

    const deploy = <E, R>(engine: Layer.Layer<PipelineEngine.PipelineEngine, E, R>) =>
      redeployed.layer.pipe(
        Layer.provide(engine),
        Layer.build,
        Effect.map(Context.get(redeployed)),
      );

    yield* Effect.gen(function* () {
      const service = yield* deploy(
        LocalPipelineEngine.layerSql(
          Worker.make(
            Parent.toLayer({ run: (id) => Child(id) }),
            Child.toLayer(() => Effect.die("bug")),
          ),
        ),
      );

      yield* Effect.flip(service.evaluate(jobs.insert([{ id: 1 }])));
    }).pipe(Effect.scoped);

    const batches: (readonly number[])[] = [];
    const answered = yield* Deferred.make<void>();

    const service = yield* deploy(
      LocalPipelineEngine.layerSql(
        Worker.make(
          Parent.toLayer({
            batch: { maxSize: 2, maxWait: 0 },
            resources: [quota],
            run: (ids) =>
              Effect.sync(() => {
                batches.push(ids);
                return ids.map((id) => Result.succeed(id * 10));
              }),
          }),
          Child.toLayer({
            resources: [quota],
            run: (id) => Effect.as(Deferred.await(answered), id),
          }),
        ),
      ),
    ).pipe(Effect.provide(quota.layer(Resource.maxConcurrency(1))));

    // The child holds the only slot, so both parents are ready when it answers.
    const second = yield* service.evaluate(jobs.insert([{ id: 2 }]), { wait: false });
    yield* Deferred.succeed(answered, undefined);
    yield* second;
    yield* service.evaluate(jobs.insert([{ id: 1 }]));
    expect(batches.flat().toSorted()).toEqual([1, 2]);
    const totals = yield* service.snapshot(Totals);

    expect(totals).toEqual([
      { id: 1, total: 10 },
      { id: 2, total: 20 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(Sql)),
);
