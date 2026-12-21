import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type * as Dispatch from "./dispatch.ts";
import {
  type History,
  type LogicalCall,
  nextAttempt,
  type PhysicalCall,
  settled,
  Status,
} from "./execution.ts";
import type * as Fn from "./fn.ts";
import { EngineError } from "./pipelineEngine.ts";
import type { Call, Results } from "./workerProtocol.ts";

// Preserve request order even when different inputs share a logical child.
export const bind = Effect.fnUntraced(function* (
  parent: LogicalCall,
  physicalCallId: string,
  reply: PhysicalCall["calls"][number]["reply"],
  functions: ReadonlyMap<string, Fn.Logical>,
  history: History,
  demand: (functionId: string, input: unknown) => LogicalCall,
) {
  if (!Predicate.isTagged(reply, "Suspended")) {
    return;
  }

  const edges = [...(history.dependencies.get(parent.logicalCallId) ?? [])];

  for (const request of reply.calls) {
    const fn = functions.get(request.functionId);

    if (!fn) {
      return yield* EngineError.make({ cause: `Unknown child function: ${request.functionId}` });
    }

    const input = yield* fn.input.pipe(
      Schema.toType,
      Schema.toCodecJson,
      Schema.decodeEffect,
    )(request.input);

    const child = demand(request.functionId, input);
    const reachable = new Set([child.logicalCallId]);

    for (const id of reachable) {
      if (id === parent.logicalCallId) {
        return yield* EngineError.make({ cause: `Cyclic call to ${parent.functionId}` });
      }

      const call = history.logical.get(id)!;

      if (!settled(call)) {
        for (const edge of history.dependencies.get(id) ?? []) {
          reachable.add(edge.childLogicalCallId);
        }
      }
    }

    edges.push({
      parentLogicalCallId: parent.logicalCallId,
      physicalCallId,
      childLogicalCallId: child.logicalCallId,
      request,
    });
  }

  history.dependencies.set(parent.logicalCallId, edges);
});

// Earlier results are replayed but must not wake the parent again.
export function ready(parent: LogicalCall, history: History) {
  const edges = history.dependencies.get(parent.logicalCallId)!;
  const latest = edges.at(-1)!.physicalCallId;
  return edges.some(
    ({ physicalCallId, childLogicalCallId }) =>
      physicalCallId === latest && settled(history.logical.get(childLogicalCallId)!),
  );
}

export const prepare = Effect.fnUntraced(function* (
  parent: LogicalCall,
  functions: ReadonlyMap<string, Fn.Logical>,
  history: History,
) {
  const replay = Status.guards.Suspended(parent.status);

  const call: Dispatch.Call = {
    logicalCallId: parent.logicalCallId,
    input: parent.input,
    attempt: nextAttempt(parent),
    wait: !replay && parent.attempt > 0,
  };

  const results = MutableHashMap.empty<typeof Call.Type, (typeof Results.Type)[number]>();

  for (const { request, childLogicalCallId } of history.dependencies.get(parent.logicalCallId) ??
    []) {
    const { status } = history.logical.get(childLogicalCallId)!;

    if (!Status.guards.Succeeded(status) && !Status.guards.Failed(status)) {
      continue;
    }

    if (MutableHashMap.has(results, request)) {
      continue;
    }

    const fn = functions.get(request.functionId)!;

    const child = Status.guards.Succeeded(status)
      ? Result.succeed(status.value)
      : Result.fail(status.error);

    const output = fn.output.pipe(Schema.toType, Schema.toCodecJson);
    const error = fn.error.pipe(Schema.toType, Schema.toCodecJson);
    const value = yield* Schema.encodeUnknownEffect(Schema.Result(output, error))(child);

    MutableHashMap.set(results, request, { ...request, result: value });
  }

  return MutableHashMap.size(results)
    ? { ...call, results: [...MutableHashMap.values(results)] }
    : call;
});
