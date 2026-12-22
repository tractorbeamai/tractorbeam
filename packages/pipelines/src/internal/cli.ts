#!/usr/bin/env node
// The `tractorbeam` command. Only package.json's `bin` points here, so the
// modules that workers import never load Node's process or terminal services.
import { createRequire } from "node:module";

import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as NodeRuntime from "@effect/platform-node-shared/NodeRuntime";
import * as NodeStdio from "@effect/platform-node-shared/NodeStdio";
import * as NodeTerminal from "@effect/platform-node-shared/NodeTerminal";
import * as Cause from "effect/Cause";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";

const entry = "tractorbeam.run.ts";

const run = Command.make(
  "run",
  {
    args: Argument.String("args").pipe(
      Argument.withDescription("Passed to the program as process.argv.slice(2)"),
      Argument.variadic(),
    ),
  },
  Effect.fnUntraced(function* ({ args }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.resolve(entry);

    if (!(yield* fs.exists(file))) {
      return yield* CliError.UserError.make({ cause: `No ${entry} in ${path.dirname(file)}` });
    }

    // Variables that are already set win over the file.
    if (yield* fs.exists(".env")) {
      yield* Effect.sync(() => process.loadEnvFile(".env"));
    }

    // The program sees the arguments it would get from `node tractorbeam.run.ts`.
    process.argv.splice(1, Infinity, file, ...args);

    const url = yield* path.toFileUrl(file);

    // Its error type is erased here. A failure still sets the exit code below.
    const module: { default?: Effect.Effect<unknown> } = yield* Effect.promise(
      () => import(url.href),
    );

    if (!Effect.isEffect(module.default)) {
      return yield* CliError.UserError.make({
        cause: `${entry} must export an Effect as its default, such as LocalPipelineEngine.run(...)`,
      });
    }

    const result = yield* module.default;

    if (result !== undefined) {
      yield* Console.dir(result, { depth: null, maxArrayLength: null });
    }
  }),
).pipe(Command.withDescription(`Run ${entry} from the current directory`));

const { version } = createRequire(import.meta.url)("../../package.json") as { version: string };

const NodeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, NodeStdio.layer, NodeTerminal.layer),
  ),
);

Command.make("tractorbeam").pipe(
  Command.withSubcommands([run]),
  Command.run({ version }),
  // Keeps failures out of the program's output. The CLI has already printed its own.
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause) || !cause.pipe(Cause.squash, Runtime.getErrorReported)
      ? Effect.void
      : cause.pipe(Cause.pretty, Console.error),
  ),
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- This is the command's entry point.
  Effect.provide(NodeServices),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
