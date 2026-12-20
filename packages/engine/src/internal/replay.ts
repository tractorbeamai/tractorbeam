import type * as Fn from "@tractorbeam/sdk/Fn";
import { EngineError } from "@tractorbeam/sdk/PipelineEngine";
import type { Results } from "@tractorbeam/sdk/WorkerProtocol";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type * as Dispatch from "./dispatch.ts";
import { type RecordedCall, result } from "./execution.ts";
import { encode } from "./value.ts";

// Returns every dependency of a newly suspended parent, or undefined when its
// latest invocation is already bound. Bind a request once: a later computation
// with the same memo key must never substitute a different result.
export const bind = Effect.fnUntraced(function* (
  parent: RecordedCall,
  functions: ReadonlyMap<string, Fn.Logical>,
  history: ReadonlyMap<string, RecordedCall>,
  demand: (functionId: string, input: unknown) => RecordedCall,
) {
  const report = parent.attempts.at(-1);

  if (
    !Predicate.isTagged(report?.reply, "Suspended") ||
    parent.dependencies?.at(-1)?.physicalCallId === report.physicalCallId
  ) {
    return undefined;
  }

  const edges = [...(parent.dependencies ?? [])];

  for (const request of report.reply.calls) {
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

      const call = history.get(id)!;

      if (call.status !== "settled") {
        for (const edge of call.dependencies ?? []) {
          reachable.add(edge.childLogicalCallId);
        }
      }
    }

    edges.push({
      ...request,
      physicalCallId: report.physicalCallId,
      childLogicalCallId: child.logicalCallId,
    });
  }

  return edges;
});

// Earlier results are replayed but must not wake the parent again.
export function ready(parent: RecordedCall, history: ReadonlyMap<string, RecordedCall>) {
  const latest = parent.attempts.at(-1)?.physicalCallId;
  return parent.dependencies?.some(
    ({ physicalCallId, childLogicalCallId }) =>
      physicalCallId === latest && history.get(childLogicalCallId)!.status === "settled",
  );
}

export const prepare = Effect.fnUntraced(function* (
  parent: RecordedCall,
  functions: ReadonlyMap<string, Fn.Logical>,
  history: ReadonlyMap<string, RecordedCall>,
) {
  const call: Dispatch.Call = { logicalCallId: parent.logicalCallId, input: parent.input };

  if (!parent.dependencies) {
    return call;
  }

  const results = new Map<string, (typeof Results.Type)[number]>();

  for (const { functionId, input, childLogicalCallId } of parent.dependencies) {
    const child = result(history.get(childLogicalCallId)!);

    if (!child) {
      continue;
    }

    const key = encode([functionId, input]);

    if (results.has(key)) {
      continue;
    }

    const fn = functions.get(functionId)!;
    const output = fn.output.pipe(Schema.toType, Schema.toCodecJson);
    const error = fn.error.pipe(Schema.toType, Schema.toCodecJson);
    const value = yield* Schema.encodeUnknownEffect(Schema.Result(output, error))(child);

    results.set(key, { functionId, input, result: value });
  }

  return { ...call, results: [...results.values()] };
});
