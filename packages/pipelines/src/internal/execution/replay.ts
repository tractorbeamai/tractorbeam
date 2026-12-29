import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Workflow from "effect/workflow/Workflow";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";

import { EngineError } from "../engine.ts";
import type * as Fn from "../fn.ts";

const Request = Schema.Struct({ functionId: Schema.String, input: Schema.Json });
export const Results = Schema.Array(
  Schema.Struct({
    ...Request.fields,
    result: Schema.Result(Schema.Json, Schema.Json),
  }),
);
export const Suspended = Schema.TaggedStruct("Suspended", {
  requests: Schema.NonEmptyArray(Request),
});

const { WorkflowInstance } = WorkflowEngine;

export class Evaluation extends Context.Service<
  Evaluation,
  {
    readonly results: HashMap.HashMap<typeof Request.Type, (typeof Results.Type)[number]["result"]>;
    readonly requests: MutableHashSet.MutableHashSet<typeof Request.Type>;
    readonly instance: WorkflowEngine.WorkflowInstance["Service"];
  }
>()("@tractorbeam/pipelines/internal/execution/replay/Evaluation") {}

const pass = Workflow.make("Fn", { payload: {}, idempotencyKey: () => "" }).annotate(
  Workflow.CaptureDefects,
  false,
);

// A suspended pass leaves no resident fiber or scope on the worker.
function evaluate<A, E, R>(
  body: Effect.Effect<A, E, R>,
  id: string,
  results: Evaluation["Service"]["results"],
  requests: Evaluation["Service"]["requests"],
) {
  return Effect.acquireUseRelease(
    Effect.sync(() => WorkflowInstance.initial(pass, id)),
    (instance) =>
      body.pipe(
        Effect.provideService(Evaluation, { results, requests, instance }),
        Workflow.intoResult,
        Effect.provideService(WorkflowInstance, instance),
      ),
    (instance) => Scope.close(instance.scope, Exit.void),
  );
}

export function invoke<I, O, E, Callable>(
  functionId: string,
  input: Schema.Schema<I>,
  output: Schema.Schema<O>,
  error: Schema.Schema<E>,
) {
  const encode = input.pipe(Schema.toType, Schema.toCodecJson, Schema.encodeEffect);

  const decode = Schema.decodeEffect(
    Schema.Result(
      output.pipe(Schema.toType, Schema.toCodecJson),
      error.pipe(Schema.toType, Schema.toCodecJson),
    ),
  );

  const call = Effect.fnUntraced(function* (value: I) {
    const { results, requests, instance } = yield* Evaluation;
    const request = { functionId, input: yield* encode(value).pipe(Effect.orDie) };
    const result = HashMap.get(results, request);

    if (Option.isSome(result)) {
      return yield* decode(result.value).pipe(Effect.orDie, Effect.flatMap(Effect.fromResult));
    }

    MutableHashSet.add(requests, request);
    return yield* Workflow.suspend(instance);
  });

  // Only the types carry which function a handler calls.
  return call as (value: I) => Effect.Effect<O, E, Evaluation | Callable>;
}

// Isolate interruptions so the first missing result doesn't cancel sibling discovery.
export const all = Effect.fnUntraced(function* <A, E, R>(jobs: readonly Effect.Effect<A, E, R>[]) {
  const { instance, results, requests } = yield* Evaluation;

  const replies = yield* Effect.forEach(
    jobs,
    (job) => evaluate(job, instance.executionId, results, requests),
    {
      concurrency: 16,
    },
  );

  if (!replies.every((reply) => Predicate.isTagged(reply, "Complete"))) {
    return yield* Workflow.suspend(instance);
  }

  return yield* Effect.forEach(replies, (reply) => reply.exit, { concurrency: 1 });
});

export const run = Effect.fnUntraced(function* <A, E, R>(
  body: Effect.Effect<A, E, R>,
  id: string,
  results: typeof Results.Type = [],
) {
  const requests = MutableHashSet.empty<typeof Request.Type>();

  const answers = HashMap.fromIterable(
    results.map(({ result, ...request }) => [request, result] as const),
  );

  const result = yield* evaluate(body, id, answers, requests);

  if (Predicate.isTagged(result, "Complete")) {
    return yield* Effect.map(result.exit, Result.succeed);
  }

  const [first, ...rest] = requests;

  if (!first) {
    return yield* Effect.die("Suspended without a function dependency");
  }

  return Suspended.make({ requests: [first, ...rest] });
});

/** The function and input of each child that a worker requested. */
export const requested = Effect.fnUntraced(function* (
  { requests }: typeof Suspended.Type,
  functions: ReadonlyMap<string, Fn.Logical>,
) {
  return yield* Effect.forEach(
    requests,
    Effect.fnUntraced(function* ({ functionId, input }) {
      const fn = functions.get(functionId);

      if (!fn) {
        return yield* EngineError.invalid(`Unknown child function: ${functionId}`);
      }

      const decode = fn.input.pipe(Schema.toType, Schema.toCodecJson, Schema.decodeEffect);
      return { functionId, input: yield* decode(input) };
    }),
    { concurrency: 1 },
  );
});
