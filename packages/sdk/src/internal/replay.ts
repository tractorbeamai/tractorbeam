import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type * as Fn from "./fn.ts";
import {
  type Dependency,
  type LogicalCall,
  type Reply,
  Status,
  type Unsettled,
} from "./logicalCall.ts";
import type { Attempt } from "./physicalCall.ts";
import { EngineError } from "./pipelineEngine.ts";
import type { Call, Results } from "./workerProtocol.ts";

// Preserve request order even when different inputs share a logical child.
// Returns the new dependencies.
export const bind = Effect.fnUntraced(function* <E, R>(
  parent: LogicalCall,
  physicalCallId: string,
  reply: Reply,
  functions: ReadonlyMap<string, Fn.Logical>,
  requests: Unsettled["requests"],
  demand: (functionId: string, input: unknown) => Effect.Effect<LogicalCall, E, R>,
) {
  if (!Predicate.isTagged(reply, "Suspended")) {
    return [];
  }

  const previous = requests.get(parent.logicalCallId) ?? [];
  const edges = [...previous];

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

    const child = yield* demand(request.functionId, input);
    const reachable = new Set([child.logicalCallId]);

    for (const id of reachable) {
      if (id === parent.logicalCallId) {
        return yield* EngineError.make({ cause: `Cyclic call to ${parent.functionId}` });
      }

      for (const edge of requests.get(id) ?? []) {
        reachable.add(edge.childLogicalCallId);
      }
    }

    edges.push({
      parentLogicalCallId: parent.logicalCallId,
      sequence: edges.length,
      physicalCallId,
      childLogicalCallId: child.logicalCallId,
      request,
    });
  }

  return edges.slice(previous.length);
});

// Gives a replayed call the results of its earlier requests.
export const prepare = Effect.fnUntraced(function* <E, R>(
  call: Attempt,
  functions: ReadonlyMap<string, Fn.Logical>,
  requests: readonly Dependency[],
  child: (request: Dependency) => Effect.Effect<LogicalCall, E, R>,
) {
  const results = MutableHashMap.empty<typeof Call.Type, (typeof Results.Type)[number]>();

  for (const edge of requests) {
    const { request } = edge;
    const { status } = yield* child(edge);

    if (!Status.guards.Succeeded(status) && !Status.guards.Failed(status)) {
      continue;
    }

    if (MutableHashMap.has(results, request)) {
      continue;
    }

    const fn = functions.get(request.functionId)!;

    const outcome = Status.guards.Succeeded(status)
      ? Result.succeed(status.value)
      : Result.fail(status.error);

    const output = fn.output.pipe(Schema.toType, Schema.toCodecJson);
    const error = fn.error.pipe(Schema.toType, Schema.toCodecJson);
    const value = yield* Schema.encodeUnknownEffect(Schema.Result(output, error))(outcome);

    MutableHashMap.set(results, request, { ...request, result: value });
  }

  return MutableHashMap.size(results)
    ? { ...call, results: [...MutableHashMap.values(results)] }
    : call;
});
