import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import { type Source, table, Transaction, Database, view } from "./database.ts";
import { EngineError } from "./engineError.ts";
import { Lease, extend } from "./leases.ts";
import * as PhysicalCall from "./physicalCall.ts";
import type * as Pipeline from "./pipeline.ts";
import { emit, Observers } from "./pipelineReport.ts";
import * as PipelineStorage from "./pipelineStorage.ts";
import { eq, type Fields, from, type Query } from "./query.ts";
import * as Resource from "./resource.ts";
import { encode } from "./value.ts";
import { StaleAssignment } from "./workerProtocol.ts";

const leases = table("assignments/leases", Lease, { key: (lease) => lease.token });

const receipts = table(
  "assignments/receipts",
  Schema.Struct({ token: Schema.String, exit: Schema.Json }),
  { key: (receipt) => receipt.token },
);

const ledger = (resource: string, demand: Schema.Schema<unknown>) =>
  table(
    `assignments/charges/${resource}`,
    Schema.Struct({
      pipeline: Schema.String,
      physicalCallId: Schema.String,
      grant: Schema.Int,
      // The input's position in its batch.
      member: Schema.Int,
      at: Schema.Finite,
      demand,
    }),
    { key: ({ grant, member }) => encode([grant, member]) },
  );

export type Charge = ReturnType<typeof ledger>["schema"]["Type"];

// What starting a physical call reserves: a lease for an outbound worker, and
// charges by resource.
type Grant = {
  lease: Lease | undefined;
  charges: ReadonlyMap<string, readonly Charge[]>;
};

const close = Effect.fnUntraced(function* ({ token }: Lease, exit?: Schema.Json) {
  const tx = yield* Transaction;
  yield* tx.delete(leases, token);

  if (exit !== undefined) {
    yield* tx.put(receipts, { token, exit });
  }
});

/**
 * Everything the local engine records, in the engine's terms. Each operation
 * lands whole or not at all. The engine's writer lock orders them. `demands`
 * gives the schema of what a call can be charged for each resource.
 */
export const make = Effect.fnUntraced(function* (
  demands: ReadonlyMap<string, Schema.Schema<unknown>>,
) {
  const db = yield* Database;
  const observers = yield* Observers;

  const ledgers = new Map(
    Array.from(demands, ([resource, demand]) => [resource, ledger(resource, demand)]),
  );

  yield* db.define(leases, receipts, ...ledgers.values());

  const open: Effect.Effect<readonly Lease[], EngineError> = db
    .query(from(leases).select((lease) => lease))
    .pipe(EngineError.refail);

  const live = Effect.fnUntraced(function* (
    read: Pick<Database["Service"], "get">,
    token: string,
    now: number,
  ) {
    const lease = yield* read.get(leases, token).pipe(Effect.orDie);
    return lease && now < lease.expires ? lease : yield* StaleAssignment.make();
  });

  const reserve = Effect.fnUntraced(function* ({ lease, charges }: Grant) {
    const tx = yield* Transaction;

    if (lease) {
      yield* tx.put(leases, lease);
    }

    for (const [resource, rows] of charges) {
      const ledger = ledgers.get(resource)!;

      for (const row of rows) {
        yield* tx.put(ledger, row);
      }
    }
  });

  return {
    leases: open,
    // The lease a report may still settle, or undefined if it already did.
    report: Effect.fnUntraced(function* (token: string, exit: Schema.Json, now: number) {
      const receipt = yield* db.get(receipts, token).pipe(Effect.orDie);

      if (!receipt) {
        return yield* live(db, token, now);
      }

      return Equal.equals(receipt.exit, exit) ? undefined : yield* StaleAssignment.make();
    }),
    renew: (token: string, now: number) =>
      db
        .transaction(
          Effect.gen(function* () {
            const tx = yield* Transaction;
            const lease = yield* live(tx, token, now);
            yield* tx.put(leases, extend(lease, now)).pipe(Effect.orDie);
          }),
        )
        .pipe(Effect.catchTag(["DatabaseError", "ViewError"], Effect.die)),
    // Closes a lease whose call no registered pipeline is running.
    release: (lease: Lease) => db.transaction(close(lease)).pipe(EngineError.refail),
    // Every charge recorded against a resource. Fails if its demand schema changed.
    charges: (resource: string): Effect.Effect<readonly Charge[], EngineError> =>
      db.query(from(ledgers.get(resource)!).select((charge) => charge)).pipe(EngineError.refail),
    // One policy's decision about a candidate, over the charges recorded so far.
    decide: Effect.fnUntraced(function* (
      resource: string,
      tables: Resource.Requirement<never>["tables"],
      policy: Query<Fields>,
      { active, pending, candidate, now }: Resource.Observation,
    ) {
      const charges = ledgers.get(resource)!;
      const input = Schema.Struct({ demand: demands.get(resource)! });

      const holders = table("holders", Schema.Struct({ id: Schema.String }), {
        key: ({ id }) => id,
      });

      const answers = new Map();

      const held = from(charges)
        .semiJoin(holders, (charge, holder) => eq(charge.physicalCallId, holder.id))
        .select(({ grant, at, demand }) => ({ grant, at, demand }));

      const sources = new Map<string, Source>([
        [
          tables.admitted.id,
          from(charges).select(({ grant, at, demand }) => ({ grant, at, demand })),
        ],
        [
          tables.active.id,
          view("active", held, {
            sources: new Map<string, Source>([
              [charges.id, from(charges).select((charge) => charge)],
              [holders.id, { schema: holders.schema, copied: active.map((id) => ({ id })) }],
            ]),
            answers,
          }),
        ],
        [tables.pending.id, { schema: input, copied: pending.map((demand) => ({ demand })) }],
        [tables.candidate.id, { schema: input, copied: candidate.map((demand) => ({ demand })) }],
        [tables.clock.id, { schema: Schema.Struct({ now: Schema.Finite }), copied: [{ now }] }],
      ]);

      const rows = yield* db.rows(view("policy", policy, { sources, answers }));
      return yield* Effect.try({
        try: () => Resource.decision(rows),
        catch: (cause) => EngineError.make({ cause }),
      });
    }, EngineError.refail),
    pipeline: Effect.fnUntraced(function* (
      plan: Pipeline.LogicalPlan,
      retry: Parameters<typeof PipelineStorage.make>[2],
    ) {
      const storage = yield* PipelineStorage.make(plan, db, retry);

      return {
        ...storage,
        // Settles what a restart interrupted: every running call without a lease.
        recover: Effect.gen(function* () {
          const held = yield* open;

          const leased = new Set(
            held.filter((l) => l.pipeline === plan.name).map((l) => l.physicalCallId),
          );

          const running = observers.length ? yield* storage.running : [];
          yield* storage.recover(leased);

          for (const call of running) {
            if (!leased.has(call.physicalCallId)) {
              yield* emit(observers, plan.name, call, PhysicalCall.Outcome.Unknown());
            }
          }
        }),
        start: (call: PhysicalCall.Running, grant: Grant) =>
          Effect.andThen(storage.start(call, reserve(grant)), emit(observers, plan.name, call)),
        settle: (
          call: PhysicalCall.Running,
          outcome: PhysicalCall.Outcome,
          at: number,
          report?: { lease: Lease; exit: Schema.Json | undefined },
        ) =>
          Effect.andThen(
            storage.settle(
              call,
              outcome,
              at,
              report ? close(report.lease, report.exit) : Effect.void,
            ),
            emit(observers, plan.name, call, outcome),
          ),
      };
    }, EngineError.refail),
  };
}, EngineError.refail);

export type EngineStorage = Effect.Success<ReturnType<typeof make>>;
