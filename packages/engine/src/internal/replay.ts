import type * as Fn from "@tractorbeam/sdk/Fn";
import { EngineError } from "@tractorbeam/sdk/PipelineEngine";
import type { Results } from "@tractorbeam/sdk/WorkerProtocol";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type * as Dispatch from "./dispatch.ts";
import { type RecordedCall, result } from "./execution.ts";
import { encode } from "./value.ts";

// Bind a request once. A later computation with the same memo key must
// never substitute a different result into an existing parent.
export const bind = Effect.fnUntraced(function* (
  parent: RecordedCall,
  functions: ReadonlyMap<string, Fn.Logical>,
  history: ReadonlyMap<string, RecordedCall>,
  demand: (target: string, input: unknown) => RecordedCall,
) {
  const report = parent.attempts.at(-1);

  if (
    !Predicate.isTagged(report?.reply, "Suspended") ||
    parent.dependencies?.at(-1)?.physicalCallId === report.physicalCallId
  ) {
    return;
  }

  const edges = [...(parent.dependencies ?? [])];

  for (const request of report.reply.calls) {
    const fn = functions.get(request.target);

    if (!fn) {
      return yield* EngineError.make({ cause: `Unknown child function: ${request.target}` });
    }

    const input = yield* fn.input.pipe(
      Schema.toType,
      Schema.toCodecJson,
      Schema.decodeEffect,
    )(request.input);

    const child = demand(request.target, input);
    const reachable = new Set([child.logicalCallId]);

    for (const id of reachable) {
      if (id === parent.logicalCallId) {
        return yield* EngineError.make({ cause: `Cyclic call to ${parent.target}` });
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

  parent.dependencies = edges;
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

  for (const { target, input, childLogicalCallId } of parent.dependencies) {
    const child = result(history.get(childLogicalCallId)!);

    if (!child) {
      continue;
    }

    const key = encode([target, input]);

    if (results.has(key)) {
      continue;
    }

    // Execution history already stores failures as JSON.
    const output = functions.get(target)!.output.pipe(Schema.toType, Schema.toCodecJson);
    const value = yield* Schema.encodeUnknownEffect(Schema.Result(output, Schema.Json))(child);

    results.set(key, { target, input, result: value });
  }

  return { ...call, results: [...results.values()] };
});
