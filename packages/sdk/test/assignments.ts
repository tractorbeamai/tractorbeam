import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import * as Admission from "../src/internal/admission.ts";
import * as EngineWriter from "../src/internal/engineWriter.ts";
import * as Execution from "../src/internal/execution.ts";
import { Requirements } from "../src/internal/fn.ts";
import * as Invocation from "../src/internal/invocation.ts";
import { EngineError } from "../src/internal/pipelineEngine.ts";
import type { Resources } from "../src/internal/procedure.ts";
import { layerMemory, Storage } from "../src/internal/storage.ts";
import { Rpcs, type Worker } from "../src/internal/worker.ts";
import { type Procedure, Rejected } from "../src/internal/workerProtocol.ts";

export { Control, Unschedulable } from "../src/internal/admission.ts";

type Input<R> = Rpc.Payload<R> extends { inputs: readonly (infer I)[] } ? I : never;
type Output<R> =
  Rpc.Success<R> extends readonly (infer O)[] ? Extract<O, Result.Result<unknown, unknown>> : never;

export const makeMemory = Effect.fnUntraced(function* <R extends Procedure, Id extends string>(
  worker: Pick<Worker<R, never, never, Id>, typeof Rpcs | typeof Resources>,
) {
  const storage = yield* Layer.build(layerMemory);
  const writer = yield* EngineWriter.make(Context.get(storage, Storage));
  const admission = yield* Admission.make(writer, worker);

  const run = <Tag extends Rpc.Tag<R>>(
    tag: Tag,
    inputs: readonly Input<Rpc.ExtractTag<R, NoInfer<Tag>>>[],
  ) =>
    Effect.gen(function* () {
      const rpc = worker[Rpcs].requests.get(tag)!;
      const { retry } = Context.get(rpc.annotations, Requirements);
      const name = SecureRandom.uuidV4Unsafe();

      const calls = inputs.map((input): Invocation.Invocation => ({
        input,
        invocationId: SecureRandom.uuidV4Unsafe(),
        functionId: tag,
        since: undefined,
        memoKey: name,
        attempt: 0,
        status: Invocation.queued,
      }));

      const history: Invocation.History = {
        invocations: new Map(calls.map((call) => [call.invocationId, call])),
        executions: new Map(),
        dependencies: new Map(),
      };

      const replies = new Map<string, Result.Result<unknown, unknown> | undefined>();
      let open = true;
      let remaining = calls.length;
      let done = Deferred.makeUnsafe<void, EngineError | Rejected>();

      const reject = (cause: Cause.Cause<EngineError>) => {
        open = false;
        const failure = Cause.map(cause, (e) => (Schema.is(Rejected)(e.cause) ? e.cause : e));
        Deferred.doneUnsafe(done, Effect.failCause(failure));
      };

      const next = (id: string) => Invocation.next(history.invocations.get(id)!, retry, history);

      admission.register(name, {
        running: (id) => {
          const call = history.executions.get(id);
          return call?.status === "running" ? call : undefined;
        },
        eligible: (_, call) => open && next(call.invocationId)?.attempt === call.attempt,
        start: (execution) =>
          Effect.succeed({
            write: Effect.void,
            install: Effect.sync(() => {
              history.executions.set(execution.executionId, execution);

              for (const { invocationId: id } of execution.invocations) {
                history.invocations.set(id, Invocation.start(history.invocations.get(id)!));
              }
            }),
          }),
        settle: (execution, outcome, at) =>
          Effect.succeed({
            write: Effect.void,
            install: Effect.sync(() => {
              const finished = Execution.finish(execution, outcome, at);
              history.executions.set(execution.executionId, finished);

              if (!open) {
                return;
              }

              if (outcome._tag === "Rejected") {
                return reject(outcome.cause);
              }

              for (const { invocationId: id, reply } of finished.invocations) {
                if (reply?._tag === "Suspended") {
                  return EngineError.make({ cause: "Nested calls require a pipeline" }).pipe(
                    Cause.fail,
                    reject,
                  );
                }

                replies.set(id, reply);

                history.invocations.set(
                  id,
                  Invocation.settle(history.invocations.get(id)!, reply, retry.maxAttempts),
                );
              }

              remaining -= execution.invocations.length;

              if (remaining === 0) {
                Deferred.doneUnsafe(done, Effect.void);
              }
            }),
          }),
        block: (_, cause) => reject(cause),
      });

      yield* Effect.gen(function* () {
        while (true) {
          const round = calls.flatMap(({ invocationId }) => next(invocationId) ?? []);

          if (!round.length) {
            break;
          }

          remaining = round.length;
          done = Deferred.makeUnsafe();
          yield* admission.enqueue(name, rpc, round);
          yield* Deferred.await(done);
        }
      }).pipe(
        Effect.raceFirst(writer.stopped),
        Effect.ensuring(
          Effect.sync(() => {
            open = false;
          }),
        ),
      );

      const results: Output<Rpc.ExtractTag<R, Tag>>[] = [];

      for (const { invocationId } of calls) {
        const reply = replies.get(invocationId);

        if (reply === undefined) {
          return yield* new Cause.TimeoutError(`${tag} execution indeterminate`);
        }

        results.push(reply as Output<Rpc.ExtractTag<R, Tag>>);
      }

      return results;
    });

  return { layer: admission.layer, run };
});
