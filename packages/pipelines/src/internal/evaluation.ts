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

export const Call = Schema.Struct({ functionId: Schema.String, input: Schema.Json });
export const Results = Schema.Array(
  Schema.Struct({
    ...Call.fields,
    result: Schema.Result(Schema.Json, Schema.Json),
  }),
);
export const Suspended = Schema.TaggedStruct("Suspended", {
  calls: Schema.NonEmptyArray(Call),
});

const { WorkflowInstance } = WorkflowEngine;

export class Evaluation extends Context.Service<
  Evaluation,
  {
    readonly results: HashMap.HashMap<typeof Call.Type, (typeof Results.Type)[number]["result"]>;
    readonly calls: MutableHashSet.MutableHashSet<typeof Call.Type>;
    readonly instance: WorkflowEngine.WorkflowInstance["Service"];
  }
>()("@tractorbeam/pipelines/internal/evaluation") {}

const pass = Workflow.make("Fn", { payload: {}, idempotencyKey: () => "" }).annotate(
  Workflow.CaptureDefects,
  false,
);

// A suspended pass leaves no resident fiber or scope on the worker.
function evaluate<A, E, R>(
  body: Effect.Effect<A, E, R>,
  id: string,
  results: Evaluation["Service"]["results"],
  calls: Evaluation["Service"]["calls"],
) {
  return Effect.acquireUseRelease(
    Effect.sync(() => WorkflowInstance.initial(pass, id)),
    (instance) =>
      body.pipe(
        Effect.provideService(Evaluation, { results, calls, instance }),
        Workflow.intoResult,
        Effect.provideService(WorkflowInstance, instance),
      ),
    (instance) => Scope.close(instance.scope, Exit.void),
  );
}

export function invoke<I, O, E>(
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

  return Effect.fnUntraced(function* (value: I) {
    const { results, calls, instance } = yield* Evaluation;
    const request = { functionId, input: yield* encode(value).pipe(Effect.orDie) };
    const result = HashMap.get(results, request);

    if (Option.isSome(result)) {
      return yield* decode(result.value).pipe(Effect.orDie, Effect.flatMap(Effect.fromResult));
    }

    MutableHashSet.add(calls, request);
    return yield* Workflow.suspend(instance);
  });
}

// Isolate interruptions so the first missing result doesn't cancel sibling discovery.
export const all = Effect.fnUntraced(function* <A, E, R>(jobs: readonly Effect.Effect<A, E, R>[]) {
  const { instance, results, calls } = yield* Evaluation;

  const replies = yield* Effect.forEach(
    jobs,
    (job) => evaluate(job, instance.executionId, results, calls),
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
  const calls = MutableHashSet.empty<typeof Call.Type>();

  const answers = HashMap.fromIterable(
    results.map(({ result, ...request }) => [request, result] as const),
  );

  const result = yield* evaluate(body, id, answers, calls);

  if (Predicate.isTagged(result, "Complete")) {
    return yield* Effect.map(result.exit, Result.succeed);
  }

  const [first, ...rest] = calls;

  if (!first) {
    return yield* Effect.die("Suspended without a function dependency");
  }

  return Suspended.make({ calls: [first, ...rest] });
});
