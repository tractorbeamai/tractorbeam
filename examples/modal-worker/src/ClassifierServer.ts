// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer takes the server constructor.
import { createServer } from "node:http";
import process from "node:process";

import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai-compat";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { WorkerHttp } from "@tractorbeam/pipelines";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Schedule from "effect/Schedule";

import { Triage } from "./Triage";

const model = "Qwen/Qwen3-4B";
const revision = "1cfa9a7208912126459214e8b04321603b3df60c";
const vllm = "http://127.0.0.1:8001";

const Model = OpenAiLanguageModel.layer({ model, config: { temperature: 0 } }).pipe(
  Layer.provide(OpenAiClient.layer({ apiUrl: `${vllm}/v1` })),
);

const ready = HttpClient.get(`${vllm}/health`).pipe(
  Effect.flatMap(HttpClientResponse.filterStatusOk),
  Effect.retry({ schedule: Schedule.spaced("1 second"), times: 600 }),
);

const Server = NodeHttpServer.layerConfig(
  createServer,
  Config.all({ host: Config.String("HOST"), port: Config.Port("PORT") }),
);

// `Server` opens its port when it's built, and Modal then forwards requests.
// Build it here, after vLLM is ready.
const serve = Effect.gen(function* () {
  const app = yield* WorkerHttp.toHttpEffect(Triage);
  const server = yield* HttpServer.HttpServer;
  yield* server.serve(app);
  return yield* Effect.never;
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- See above.
}).pipe(Effect.provide(Layer.merge(Model, Server)));

// Modal's Python process starts this one and doesn't notice when it exits.
// Stop that process, so Modal replaces the container.
const stopContainer = Effect.sync(() => process.kill(process.ppid, "SIGTERM"));

const main = Effect.gen(function* () {
  // Eager mode skips graph compilation: containers start sooner but generate slower.
  const child = yield* ChildProcess.make(
    "/opt/vllm/bin/vllm",
    [
      "serve",
      model,
      "--revision",
      revision,
      "--port",
      "8001",
      "--max-model-len",
      "8192",
      "--enforce-eager",
    ],
    { stdout: "inherit", stderr: "inherit", forceKillAfter: "10 seconds" },
  );

  // Stop the container before the server closes: closing can wait 20 seconds for
  // open connections, and requests fail until Modal replaces the container.
  const exited = child.exitCode.pipe(
    // A signal, such as an out-of-memory kill, fails instead of giving a code.
    Effect.exit,
    Effect.tap((exit) => Effect.logError("vLLM exited", exit)),
    Effect.andThen(stopContainer),
    Effect.andThen(Effect.never),
  );

  return yield* Effect.andThen(ready, serve).pipe(Effect.raceFirst(exited));
});

main.pipe(
  Effect.scoped,
  Effect.tapCause((cause) => Effect.andThen(Effect.logError(cause), stopContainer)),
  Effect.provide(Layer.merge(FetchHttpClient.layer, NodeServices.layer)),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
