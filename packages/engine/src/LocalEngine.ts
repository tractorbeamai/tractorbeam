import { Database, Transaction } from "@tractorbeam/sdk/internal/Database";
import type { procedure } from "@tractorbeam/sdk/internal/procedure";
import { encode } from "@tractorbeam/sdk/internal/value";
import type { Members } from "@tractorbeam/sdk/Pipeline";
import type { Fields, Query } from "@tractorbeam/sdk/Query";
import * as Worker from "@tractorbeam/sdk/Worker";
import { ZSet } from "@tractorbeam/sdk/ZSet";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type * as RpcClient from "effect/rpc/RpcClient";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { layer as engineLayer, EngineError, type Encoded } from "./Engine.ts";
import { evaluate, pending } from "./internal/evaluate.ts";

type Outcome = {
  key: string;
  logicalCallId: string;
  retain: boolean;
  success: boolean;
  value: unknown;
};
type Delivery = {
  target: string;
  deliveryId: string;
  changes: ZSet<unknown>;
  attempt?: number;
  logicalCallId?: string;
};
const error = (cause: unknown) => EngineError.make({ cause });
const planId = ({ from, steps, select }: Query<Fields>) => encode([from, steps, select]);

// One local writer per pipeline revision. Resolve the DAG against a private
// snapshot, then publish all relations and delivery obligations in one commit.
export function layer<const P extends Members & { name: string }>(pipeline: P, revision: string) {
  const { rpcs } = Worker.from<P["functions"], P["outboxes"]>(pipeline);
  return engineLayer(
    Effect.gen(function* () {
      const db = yield* Database;
      const lock = yield* Semaphore.make(1);
      // The toy engine uses Effect's in-memory transport. It skips wire codecs,
      // so validate both sides where the interpreter erases the query's types.
      type PhysicalRpc = ReturnType<typeof procedure>["rpc"];
      const typed = yield* RpcTest.makeClient(rpcs, { flatten: true });
      const client = typed as unknown as RpcClient.RpcClient.Flat<PhysicalRpc>;
      const name = (kind: string, id = "") => encode([pipeline.name, revision, kind, id]);
      const published = (query: Query<Fields>) => name("query", planId(query));
      const queries = [...(pipeline.views ?? []), ...pipeline.outboxes];
      const installed = new Set(queries.map((item) => published(item.query)));

      const run = Effect.fnUntraced(function* (
        key: string,
        input: unknown,
        logicalCallId: string,
        attempt: number,
      ) {
        const rpc = rpcs.requests.get(key) as PhysicalRpc | undefined;

        if (!rpc) {
          return yield* Effect.fail(error(`Unknown procedure: ${key}`));
        }

        const payload = yield* Schema.decodeEffect(rpc.payloadSchema)({
          inputs: [input],
          logicalCallIds: [logicalCallId],
          physicalCallId: SecureRandom.uuidV4Unsafe(),
          attempt,
        });

        const result = yield* client(key, payload);
        const checked = yield* Schema.decodeEffect(rpc.successSchema)(result);
        return {
          result: Result.map(checked, (outputs) => outputs[0]),
          failureSchema: rpc.successSchema.failure,
        };
      });

      // A failed delivery stays at the head. Reopening the same revision and
      // replaying the append retries it with exactly the original delivery ID.
      const flush = Effect.gen(function* () {
        const queue = name("deliveries");
        const { rows } = yield* db.snapshot(queue);

        for (const [index, [row]] of rows.entries()) {
          const delivery = row as Delivery;

          const target = pipeline.outboxes.find((o) => o.key === delivery.target);

          if (!target) {
            return yield* Effect.fail(error(`Unknown outbox: ${delivery.target}`));
          }

          // Record dispatch before sending. A crash can lose the acknowledgement,
          // so a replay keeps the delivery ID but consumes another attempt.
          const attempt = (delivery.attempt ?? 0) + 1;
          const logicalCallId = delivery.logicalCallId ?? SecureRandom.uuidV4Unsafe();
          const tail = rows.slice(index + 1);

          yield* db.commit(
            Effect.flatMap(Transaction, (tx) =>
              tx.replace(queue, [[{ ...delivery, logicalCallId, attempt }, 1n], ...tail]),
            ),
          );

          const { result } = yield* run(
            target.rpc._tag,
            { deliveryId: delivery.deliveryId, changes: delivery.changes },
            logicalCallId,
            attempt,
          );

          if (Result.isFailure(result)) {
            return yield* Effect.fail(error(result.failure));
          }

          yield* db.commit(Effect.flatMap(Transaction, (tx) => tx.replace(queue, tail)));
        }
      });

      const append = Effect.fn("local.append")(function* (
        inbox: string,
        id: string,
        delta: ZSet<unknown>,
      ) {
        yield* flush;
        const receipt = name("receipt", encode([inbox, id]));

        const {
          rows: [seen],
        } = yield* db.snapshot(receipt);

        if (seen) {
          return seen[0] as string;
        }

        const commit = SecureRandom.uuidV4Unsafe();
        const sources = new Map<string, ZSet<unknown>>();

        for (const source of pipeline.inboxes) {
          const { rows } = yield* db.snapshot(name("input", source.id));
          sources.set(source.id, rows);
        }

        const previous = sources.get(inbox);

        if (!previous) {
          return yield* Effect.fail(error(`Unknown inbox: ${inbox}`));
        }

        const next = yield* Effect.try({
          try: () => ZSet.consolidate([...previous, ...delta]),
          catch: error,
        });

        if (next.some(([, weight]) => weight < 0n)) {
          return yield* Effect.fail(error("Input multiplicity below zero"));
        }

        sources.set(inbox, next);

        const outcomes = new Map<string, Outcome>();

        const recorded = yield* db.snapshot(name("outcomes"));

        for (const [row] of recorded.rows) {
          const outcome = row as Outcome;
          outcomes.set(outcome.key, outcome);
        }

        const live = new Set<string>();
        const outputs = new Map<string, ZSet<unknown>>();
        // Resolve a view before its dependents. A missing outcome suspends only
        // the affected rows. Re-evaluate after recording the distinct misses.
        const remaining = new Set(queries);

        while (remaining.size) {
          const item = [...remaining].find((q) => sources.has(q.query.from));

          if (!item) {
            return yield* Effect.fail(error("Missing input or cyclic view dependency"));
          }

          const input = sources.get(item.query.from)!;
          const misses = new Map<string, { target: string; arg: unknown; retain: boolean }>();

          const rows = yield* Effect.try({
            try: () =>
              evaluate(item.query, input, (fn, arg) => {
                const target = pipeline.functions.find((f) => f.id === fn);

                if (!target) {
                  throw new Error(`Unknown function: ${fn}`);
                }

                const key = encode(target.memoKey(arg as never));
                live.add(key);
                const outcome = outcomes.get(key);

                if (!outcome && !misses.has(key)) {
                  misses.set(key, { target: target.rpc._tag, arg, retain: target.memo });
                }

                return outcome?.success ? outcome.value : pending;
              }),
            catch: error,
          });

          for (const [key, { target, arg, retain }] of misses) {
            const logicalCallId = SecureRandom.uuidV4Unsafe();
            const { result, failureSchema } = yield* run(target, arg, logicalCallId, 1);

            outcomes.set(key, {
              key,
              logicalCallId,
              retain,
              success: Result.isSuccess(result),
              value: Result.isSuccess(result)
                ? result.success
                : yield* Schema.encodeEffect(Schema.toCodecJson(failureSchema))(result.failure),
            });
          }

          if (misses.size) {
            continue;
          }

          outputs.set(published(item.query), rows);

          if (pipeline.views?.includes(item)) {
            sources.set(item.id, rows);
          }

          remaining.delete(item);
        }

        yield* db.commit(
          Effect.gen(function* () {
            const tx = yield* Transaction;
            yield* tx.insert(receipt, commit);
            yield* tx.replace(name("input", inbox), next);

            yield* tx.replace(
              name("outcomes"),
              [...outcomes.values()].filter((o) => o.retain || live.has(o.key)).map((o) => [o, 1n]),
            );

            for (const target of pipeline.outboxes) {
              const relation = published(target.query);
              const before = yield* tx.rows(relation);
              const changes = ZSet.difference(outputs.get(relation)!, before);

              if (changes.length) {
                yield* tx.insert(name("deliveries"), {
                  target: target.key,
                  deliveryId: encode([commit, target.id]),
                  changes,
                });
              }
            }

            for (const [relation, rows] of outputs) {
              yield* tx.replace(relation, rows);
            }
          }),
        );

        yield* flush;
        return commit;
      });

      return {
        append: (...args) =>
          append(...args).pipe(
            lock.withPermits(1),
            Effect.mapError((e) => (Predicate.isTagged(e, "EngineError") ? e : error(e))),
          ),
        snapshot: (q) =>
          installed.has(published(q))
            ? db.snapshot(published(q)).pipe(Effect.mapError(error))
            : Effect.fail(error("Query is not installed")),
        subscribe: (q, after) =>
          installed.has(published(q))
            ? db
                .subscribe(published(q), after)
                .pipe(
                  Stream.mapError((e) => (Predicate.isTagged(e, "InvalidFrontier") ? e : error(e))),
                )
            : Stream.fail(error("Query is not installed")),
      } satisfies Encoded;
    }),
  );
}
