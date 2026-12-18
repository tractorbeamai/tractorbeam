import { fileURLToPath } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { host } from "./Host.ts";

// Stand in for a customer starting Slot.ts in their own environment.
const customer = Effect.fnUntraced(function* (url: string) {
  const file = fileURLToPath(new URL("./Slot.ts", import.meta.url));
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const code = yield* spawner.exitCode(
    ChildProcess.make(process.execPath, [file, url], {
      stdout: "inherit",
      stderr: "inherit",
      forceKillAfter: "2 seconds",
    }),
  );

  return yield* Effect.fail({ _tag: "WorkerExited" as const, code });
});

await Effect.runPromise(host(customer).pipe(Effect.provide(NodeServices.layer)));
