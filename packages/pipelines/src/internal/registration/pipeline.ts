import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import type * as Inbox from "../../Inbox.ts";
import type { View } from "../../View.ts";
import {
  named,
  PipelineEngine,
  type Evaluate,
  type ReadError,
  type EngineError,
} from "../engine.ts";
import { Logical } from "../execution/logicalCall.ts";
import * as PhysicalCall from "../execution/physicalCall.ts";
import type * as Fn from "../fn.ts";
import type * as Outbox from "../outbox.ts";
import type { Change, Fields, Query } from "../query/query.ts";
import type * as Resource from "../scheduling/resource.ts";
import type * as Worker from "../worker/worker.ts";

export type Members<
  Inboxes extends readonly Inbox.Any[] = readonly Inbox.Any[],
  Functions extends readonly Fn.Any[] = readonly Fn.Any[],
  Views extends readonly View<Fields>[] = readonly View<Fields>[],
  Outboxes extends readonly Outbox.Any[] = readonly Outbox.Any[],
  Resources extends readonly Resource.Any[] = readonly Resource.Any[],
> = {
  readonly inboxes?: Inboxes;
  readonly functions?: Functions;
  readonly views?: Views;
  readonly outboxes?: Outboxes;
  /** Every resource that the functions use, or that queries read. */
  readonly resources?: Resources;
};

// Only logical data crosses into the engine. Even inline handlers belong to
// the worker, and a namespace includes declarations unreachable from outboxes.
export type LogicalPlan = {
  readonly name: string;
  readonly inboxes: readonly Pick<Inbox.Any, "id" | "schema">[];
  readonly functions: readonly Fn.Logical[];
  readonly views: readonly { id: string; query: Query<Fields> }[];
  readonly outboxes: readonly Outbox.Logical[];
  readonly resources: readonly Resource.Declared[];
};

export type Statement = Query<Fields> | Inbox.Insert;
export type Evaluation<A, E = ReadError> = Effect.Effect<A, E>;
export type InsertEvaluation = Evaluation<void, EngineError> & { readonly id: string };
export type Input = { readonly key?: string; readonly value: unknown };

/**
 * Backend operations for one registered pipeline. Rows use the encoded side
 * of `Schema.toType`: a number parsed from text stays a number on both paths.
 */
export interface Encoded {
  readonly send: (
    inbox: string,
    rows: readonly Input[],
  ) => Effect.Effect<InsertEvaluation, EngineError>;
  readonly submit: (
    query: Query<Fields>,
  ) => Effect.Effect<Evaluation<readonly unknown[]>, EngineError>;
  readonly snapshot: (view: string) => Effect.Effect<readonly unknown[], EngineError>;
  readonly subscribe: (view: string) => Stream.Stream<readonly Change<unknown>[], EngineError>;
}

export interface Service {
  readonly evaluate: Evaluate;
  readonly snapshot: <F extends Fields>(
    view: View<F>,
  ) => Effect.Effect<readonly Schema.Struct.Type<F>[], ReadError>;
  // Every current row, then net changes. For every occurrence, query immutable event rows.
  readonly subscribe: <F extends Fields>(
    view: View<F>,
  ) => Stream.Stream<readonly Change<Schema.Struct.Type<F>>[], ReadError>;
}

const logical = <L>(member: Worker.Member<{ readonly [Logical]: L }>) =>
  ("definition" in member ? member.definition : member)[Logical];

function unique(kind: string, members: readonly { readonly id: string }[]) {
  const ids = new Set<string>();

  for (const { id } of members) {
    if (ids.has(id)) {
      throw new Error(`Duplicate ${kind}: ${id}`);
    }

    ids.add(id);
  }
}

export function plan(name: string, members: Required<Members>) {
  const logicalPlan: LogicalPlan = {
    name,
    inboxes: members.inboxes.map(({ id, schema }) => ({ id, schema })),
    functions: members.functions.map(logical),
    views: members.views.map(({ id, query }) => ({ id, query })),
    outboxes: members.outboxes.map(logical),
    resources: members.resources.map(({ resource }) => resource),
  };

  unique("function or outbox name", [...logicalPlan.functions, ...logicalPlan.outboxes]);

  unique("query source", [
    ...logicalPlan.inboxes,
    ...logicalPlan.views,
    ...logicalPlan.functions.flatMap((fn) => [fn.logicalCalls, fn.physicalCalls, fn.dependencies]),
    ...logicalPlan.outboxes.flatMap((outbox) => [outbox.deliveries, outbox.physicalCalls]),
    ...logicalPlan.resources.flatMap((resource) => [resource.physicalCalls, resource.usage]),
  ]);

  return logicalPlan;
}

// Inferring each list separately rejects misspelled members, which a single
// parameter constrained by optional properties would accept and ignore.
export function make<
  const N extends string,
  const Inboxes extends readonly Inbox.Any[] = readonly [],
  const Functions extends readonly Fn.Any[] = readonly [],
  const Views extends readonly View<Fields>[] = readonly [],
  const Outboxes extends readonly Outbox.Any[] = readonly [],
  const Resources extends readonly Resource.Any[] = readonly [],
>(name: N, members: Members<Inboxes, Functions, Views, Outboxes, Resources>) {
  const { inboxes = [], functions = [], views = [], outboxes = [], resources = [] } = members;

  // An omitted list infers as its default, `readonly []`.
  const lists = { inboxes, functions, views, outboxes, resources } as Required<typeof members>;
  const logicalPlan = plan(name, lists);
  const service = named<Service>()("Pipeline", name);

  const Live = Layer.effect(
    service,
    PipelineEngine.use((engine) => engine.register(logicalPlan, lists.inboxes)),
  );

  return Object.assign(service, lists, { id: name, layer: Live });
}

type Replies = {
  readonly successReplies: number;
  readonly failureReplies: number;
  readonly suspendedReplies: number;
  readonly membersWithoutReply: number;
};

type PhysicalCallEvent = {
  readonly pipeline: string;
  readonly functionId: string;
  readonly physicalCallId: string;
  readonly batchSize: number;
  /** Members whose attempt number exceeds one, including resumptions of those attempts. */
  readonly retryMembers: number;
};

/** A committed physical transition. Reply counts describe worker replies, not final logical results. */
export type Event = Data.TaggedEnum<{
  PhysicalCallStarted: PhysicalCallEvent;
  PhysicalCallFinished: PhysicalCallEvent &
    Replies & { readonly usage: readonly PhysicalCall.Measurement[] };
}>;
const Event = Data.taggedEnum<Event>();

type Counts = Replies & {
  readonly physicalCallsStarted: number;
  readonly physicalCallsFinished: number;
  readonly membersStarted: number;
  readonly retryMembersStarted: number;
};

export type Report = Counts & {
  readonly functions: readonly (Counts & { pipeline: string; functionId: string })[];
  readonly usage: readonly (PhysicalCall.Measurement & { readonly physicalCallId: string })[];
};

export type Observer = (event: Event) => Effect.Effect<void>;

export const Observers = Context.Reference<readonly Observer[]>(
  "@tractorbeam/pipelines/Observers",
  {
    defaultValue: () => [],
  },
);

/** Wrap the effect that provides the local engine. Observers run in commit order and must not wait on the engine. */
export const onEvent = (observe: Observer) =>
  Effect.updateService(Observers, (observers) => [...observers, observe]);

/** Count work across the enclosed local engine run, not work attributed to a particular evaluation. */
export const withReport = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<{ value: A; report: Report }, E, R> =>
  Effect.gen(function* () {
    const counts = () => ({
      physicalCallsStarted: 0,
      physicalCallsFinished: 0,
      membersStarted: 0,
      retryMembersStarted: 0,
      successReplies: 0,
      failureReplies: 0,
      suspendedReplies: 0,
      membersWithoutReply: 0,
    });

    const total = counts();

    const functions: Array<ReturnType<typeof counts> & { pipeline: string; functionId: string }> =
      [];

    const usage: Report["usage"][number][] = [];

    const value = yield* self.pipe(
      onEvent((event) =>
        Effect.sync(() => {
          const { pipeline, functionId, physicalCallId } = event;

          if (Event.$is("PhysicalCallFinished")(event)) {
            usage.push(...event.usage.map((entry) => ({ ...entry, physicalCallId })));
          }

          let fn = functions.find((f) => f.pipeline === pipeline && f.functionId === functionId);

          if (!fn) {
            fn = { pipeline, functionId, ...counts() };
            functions.push(fn);
          }

          for (const report of [total, fn]) {
            if (Event.$is("PhysicalCallStarted")(event)) {
              report.physicalCallsStarted++;
              report.membersStarted += event.batchSize;
              report.retryMembersStarted += event.retryMembers;
            } else {
              report.physicalCallsFinished++;
              report.successReplies += event.successReplies;
              report.failureReplies += event.failureReplies;
              report.suspendedReplies += event.suspendedReplies;
              report.membersWithoutReply += event.membersWithoutReply;
            }
          }
        }),
      ),
    );

    return { value, report: { ...total, functions, usage } };
  });

export function emit(
  observers: readonly Observer[],
  pipeline: string,
  { functionId, physicalCallId, members }: PhysicalCall.Running,
  outcome?: PhysicalCall.Outcome,
) {
  if (!observers.length) {
    return Effect.void;
  }

  const physicalCall = {
    pipeline,
    functionId,
    physicalCallId,
    batchSize: members.length,
    retryMembers: members.filter(({ attempt }) => attempt > 1).length,
  };

  const replies = Predicate.isTagged(outcome, "Replied") ? outcome.replies : [];

  const event: Event = outcome
    ? Event.PhysicalCallFinished({
        ...physicalCall,
        successReplies: replies.filter((r) => Result.isResult(r) && Result.isSuccess(r)).length,
        failureReplies: replies.filter((r) => Result.isResult(r) && Result.isFailure(r)).length,
        suspendedReplies: replies.filter((r) => !Result.isResult(r)).length,
        membersWithoutReply: members.length - replies.length,
        usage: PhysicalCall.usageOf(outcome),
      })
    : Event.PhysicalCallStarted(physicalCall);

  return Effect.forEach(
    observers,
    (observe) => Effect.ignoreCause(Effect.suspend(() => observe(event))),
    {
      concurrency: 1,
      discard: true,
    },
  );
}
