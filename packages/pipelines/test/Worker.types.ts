import { Fn, Worker, WorkerHttp } from "@tractorbeam/pipelines";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Result from "effect/Result";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Types from "effect/Types";

import {
  AnalyticsWorker,
  Deliveries,
  EmbedTrace,
  EmbeddingsLive,
  type Model,
} from "../../../examples/analytics/src/Analytics.ts";
import * as WorkerProtocol from "../src/internal/worker/protocol.ts";
import { Handlers, Rpcs } from "../src/internal/worker/worker.ts";

const embeddings = Worker.make(EmbeddingsLive);
// @ts-expect-error A worker only hosts functions and outboxes.
Worker.make(Deliveries);
// @ts-expect-error A subset cannot implement the full pipeline protocol.
embeddings[Handlers] satisfies (typeof AnalyticsWorker)[typeof Handlers];
// @ts-expect-error A declaration alone cannot run without an implementation.
Worker.make(EmbedTrace);
embeddings[Handlers] satisfies Layer.Layer<never>;

type SlotError =
  | RpcClientError.RpcClientError
  | Schema.SchemaError
  | WorkerProtocol.InvalidCompletion
  | WorkerProtocol.UnknownProcedure;
Worker.run(embeddings) satisfies Effect.Effect<never, SlotError, Worker.Client>;

const outbound = Worker.run(AnalyticsWorker);
outbound satisfies Effect.Effect<never, SlotError, Worker.Client | Model>;
declare const required: Worker.Client | Model;
required satisfies Effect.Services<typeof outbound>;
const push = WorkerHttp.toWebHandler(AnalyticsWorker);
declare const model: Model;
model satisfies Effect.Services<typeof push>;

Effect.gen(function* () {
  const client = yield* RpcTest.makeClient(embeddings[Rpcs]);

  const attempt = {
    physicalCallId: SecureRandom.uuidV4Unsafe(),
    members: [{ logicalCallId: SecureRandom.uuidV4Unsafe(), attempt: 1 }],
  } as const;

  const output = yield* client.EmbedTrace({ ...attempt, inputs: ["text"] });

  if (!("defect" in output)) {
    output.replies satisfies readonly Result.Result<readonly number[], never>[];
  }

  // @ts-expect-error A batch of one cannot replay a suspended handler.
  client.EmbedTrace({ ...attempt, inputs: ["text"], results: [] });

  // @ts-expect-error A worker only exposes its declared subset.
  client.AnalyzeTrace({ ...attempt, inputs: ["text"] });
  // @ts-expect-error Inputs retain the function's domain schema.
  client.EmbedTrace({ ...attempt, inputs: [42] });
  // @ts-expect-error A physical call cannot be empty.
  client.EmbedTrace({ ...attempt, inputs: [] });
});

const text = { input: Schema.String, output: Schema.String };
const Child = Fn.make("Child", text);
const parent = Worker.make(Fn.make("Parent", { ...text, run: (value) => Child(value) }));
const polling = Worker.run(parent);
true satisfies Types.Equals<Effect.Services<typeof polling>, Worker.Client>;
const served = WorkerHttp.toWebHandler(parent);
true satisfies Types.Equals<Effect.Services<typeof served>, Scope.Scope>;
