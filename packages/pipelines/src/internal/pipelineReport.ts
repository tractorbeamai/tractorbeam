import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";

import type * as PhysicalCall from "./execution/physicalCall.ts";
import { ConsumptionObservers, type Consumption } from "./resource.ts";

type Replies = {
  readonly successReplies: number;
  readonly failureReplies: number;
  readonly suspendedReplies: number;
  readonly membersWithoutReply: number;
};

type Call = {
  readonly pipeline: string;
  readonly functionId: string;
  readonly physicalCallId: string;
  readonly batchSize: number;
  /** Members whose attempt number exceeds one, including resumptions of those attempts. */
  readonly retryMembers: number;
};

/** A committed physical transition. Reply counts describe worker replies, not final logical results. */
export type Event = Data.TaggedEnum<{
  PhysicalCallStarted: Call;
  PhysicalCallFinished: Call & Replies;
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
  readonly consumption: readonly Consumption[];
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

    const consumption: Consumption[] = [];

    const value = yield* self.pipe(
      Effect.updateService(ConsumptionObservers, (listeners) => [
        ...listeners,
        (entry) => consumption.push(entry),
      ]),
      onEvent((event) =>
        Effect.sync(() => {
          const { pipeline, functionId } = event;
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

    return { value, report: { ...total, functions, consumption } };
  });

export function emit(
  observers: readonly Observer[],
  pipeline: string,
  { functionId, physicalCallId, calls }: PhysicalCall.Running,
  outcome?: PhysicalCall.Outcome,
) {
  if (!observers.length) {
    return Effect.void;
  }

  const call = {
    pipeline,
    functionId,
    physicalCallId,
    batchSize: calls.length,
    retryMembers: calls.filter(({ attempt }) => attempt > 1).length,
  };

  const replies = Predicate.isTagged(outcome, "Replied") ? outcome.replies : [];

  const event: Event = outcome
    ? Event.PhysicalCallFinished({
        ...call,
        successReplies: replies.filter((r) => Result.isResult(r) && Result.isSuccess(r)).length,
        failureReplies: replies.filter((r) => Result.isResult(r) && Result.isFailure(r)).length,
        suspendedReplies: replies.filter((r) => !Result.isResult(r)).length,
        membersWithoutReply: calls.length - replies.length,
      })
    : Event.PhysicalCallStarted(call);

  return Effect.forEach(
    observers,
    (observe) => Effect.ignoreCause(Effect.suspend(() => observe(event))),
    {
      concurrency: 1,
      discard: true,
    },
  );
}
