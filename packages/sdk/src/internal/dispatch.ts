import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as Schema from "effect/Schema";

import { Requirements } from "./fn.ts";
import { EngineError } from "./pipelineEngine.ts";
import { type PhysicalRpc, type Procedure, Rejected, type Results } from "./workerProtocol.ts";

export const concurrency = 16;
export type Outcome = Data.TaggedEnum<{
  Replied: { readonly replies: Rpc.Success<Procedure> };
  Unknown: {};
  Rejected: { readonly cause: Cause.Cause<EngineError> };
}>;
export const Outcome = Data.taggedEnum<Outcome>();

export type Call = {
  logicalCallId: string;
  input: unknown;
  attempt: number;
  wait: boolean;
  results?: typeof Results.Type;
};

export function payload(physicalCallId: string, calls: Arr.NonEmptyReadonlyArray<Call>) {
  const results = calls.find((call) => call.results !== undefined)?.results;

  if (results && calls.length !== 1) {
    return Effect.fail(Rejected.make({ reason: "InvalidBatch" }));
  }

  return Effect.succeed({
    physicalCallId,
    attempts: Arr.map(calls, ({ logicalCallId, attempt }) => ({ logicalCallId, attempt })),
    inputs: Arr.map(calls, ({ input }) => input),
    ...(results && { results }),
  });
}

// Both direct placements invoke an already authorized call. RpcTest skips wire codecs.
export function make<R extends Rpc.Any>(
  typed: RpcClient.RpcClient.Flat<R, RpcClientError.RpcClientError>,
) {
  const client = typed as unknown as RpcClient.RpcClient.Flat<
    PhysicalRpc,
    RpcClientError.RpcClientError
  >;

  return Effect.fnUntraced(function* (rpc: PhysicalRpc, input: Rpc.Payload<PhysicalRpc>) {
    const { timeout } = Context.get(rpc.annotations, Requirements);

    const call = client(rpc._tag, input).pipe(
      Effect.flatMap(Schema.decodeEffect(rpc.successSchema)),
      Effect.filterOrFail(
        (replies) => replies.length === input.inputs.length,
        () => Rejected.make({ reason: "WrongResultCount" }),
      ),
      // A dropped response body is uncertain. Malformed RPC data is a protocol error.
      Effect.catchTag("RpcClientError", (error) =>
        Predicate.isTagged(error.reason, "HttpError") &&
        (error.reason.kind === "TransportError" || error.reason.kind === "DecodeError")
          ? Effect.undefined
          : Effect.fail(error),
      ),
      EngineError.refail,
    );

    const invocation = yield* Effect.forkChild(
      timeout === undefined
        ? call
        : call.pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.undefined })),
    );

    const exit = yield* Fiber.await(invocation);

    if (Exit.isFailure(exit)) {
      return Cause.hasInterruptsOnly(exit.cause)
        ? Outcome.Unknown()
        : Outcome.Rejected({ cause: exit.cause });
    }

    return exit.value === undefined ? Outcome.Unknown() : Outcome.Replied({ replies: exit.value });
  });
}
