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
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Runtime from "effect/Runtime";

import { Entry } from "./localPipelineEngine.ts";
import type { Queries } from "./pipeline.ts";
import { onEvent, withReport } from "./pipelineReport.ts";
import type * as Preview from "./preview.ts";
import type { Fields, Query } from "./query.ts";

const entry = "tractorbeam.run.ts";

type Commands = {
  queries: Queries;
  plan: (query?: Query<Fields>) => Effect.Effect<Effect.Success<ReturnType<typeof Preview.plan>>>;
  inspect: Effect.Effect<Effect.Success<ReturnType<typeof Preview.inspect>>>;
  query: (query: Query<Fields>) => Effect.Effect<unknown>;
};

const load = Effect.fnUntraced(function* (args: readonly string[]) {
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
  const module: { default?: Effect.Effect<unknown> & { [Entry]?: Commands } } =
    yield* Effect.promise(() => import(url.href));

  if (!Effect.isEffect(module.default)) {
    return yield* CliError.UserError.make({
      cause: `${entry} must export an Effect as its default, such as LocalPipelineEngine.run(...)`,
    });
  }

  return module.default;
});

const execute = Effect.fnUntraced(function* (program: Effect.Effect<unknown>, reporting = true) {
  const started = new Set<string>();

  const { value, report } = yield* program.pipe(
    onEvent((event) => {
      if (!Predicate.isTagged(event, "PhysicalCallStarted") || started.has(event.functionId)) {
        return Effect.void;
      }

      started.add(event.functionId);
      return Console.error(`Running ${event.functionId}`);
    }),
    Effect.exit,
    withReport,
  );

  if (reporting) {
    for (const fn of report.functions) {
      yield* Console.error(
        `${fn.functionId}: ${fn.physicalCallsStarted} started · ${fn.successReplies} succeeded · ${fn.failureReplies} failed`,
      );
    }

    yield* Console.error(
      `Physical calls started: ${report.physicalCallsStarted} · Failed replies: ${report.failureReplies}`,
    );
  }

  const result = yield* value;

  if (result !== undefined) {
    yield* Console.dir(result, { depth: null, maxArrayLength: null });
  }
});

const run = Command.make(
  "run",
  {
    args: Argument.String("args").pipe(
      Argument.withDescription("Passed to the program as process.argv.slice(2)"),
      Argument.variadic(),
    ),
  },
  ({ args }) => Effect.flatMap(load(args), (program) => execute(program, Entry in program)),
).pipe(Command.withDescription(`Run ${entry} from the current directory`));

const showPlan = Effect.fnUntraced(function* (app: Commands, query?: Query<Fields>) {
  const result = yield* app.plan(query);
  yield* Console.log(`${result.pipeline} · Distinct inputs visible from stored answers`);

  for (const change of result.changes) {
    yield* Console.log(`${change.kind}: ${change.name}`);
  }

  for (const resource of result.resources) {
    yield* Console.log(
      `${resource.name} · ${resource.functionId} · estimated demand`,
      resource.demand,
    );
  }

  if (result.functions.length) {
    yield* Console.table(result.functions);
  } else {
    yield* Console.log("No function calls in this plan.");
  }

  if (result.functions.some((f) => f.required || f.pending)) {
    yield* Console.log("More inputs may depend on answers not yet available.");
  }

  yield* Console.log(
    "No functions executed. The plan excludes any inputs your program would insert.",
  );
});

const configured = Effect.gen(function* () {
  const program = yield* load([]);
  const app = program[Entry];

  if (!app) {
    return yield* CliError.UserError.make({
      cause: `Export LocalPipelineEngine.run(...) from ${entry}`,
    });
  }

  return app;
});

const cli = Effect.gen(function* () {
  const args = process.argv.slice(2);
  // Only these commands need the application's declarations to build their flags.
  const app = args[0] === "query" || args[0] === "plan" ? yield* configured : undefined;

  const named = (action: "query" | "plan") =>
    Object.entries(app?.queries ?? {}).map(([name, builder]) => {
      const parameters = "parameters" in builder ? builder.parameters : [];
      const flags = Object.fromEntries(parameters.map((key) => [key, Flag.String(key)]));
      return Command.make(
        name,
        flags,
        Effect.fnUntraced(function* (values) {
          const query = "decode" in builder ? yield* builder.decode(values) : builder;
          return yield* action === "plan" ? showPlan(app!, query) : execute(app!.query(query));
        }),
      );
    });

  const plan = Command.make("plan", {}, () => showPlan(app!)).pipe(
    Command.withDescription("Estimate continuous work or one named query over existing inputs"),
    Command.withSubcommands(named("plan")),
  );

  const query = Command.make("query", {}, () =>
    Console.log(`Queries: ${Object.keys(app!.queries).join(", ") || "none"}`),
  ).pipe(
    Command.withDescription("Evaluate a named query without running the entry program"),
    Command.withSubcommands(named("query")),
  );

  const inspect = Command.make(
    "inspect",
    {},
    Effect.fnUntraced(function* () {
      const application = yield* configured;
      const result = yield* application.inspect;
      yield* Console.log(`${result.pipeline} · Stored history`);
      yield* Console.table(result.functions);
    }),
  ).pipe(Command.withDescription("Inspect recorded calls without starting workers"));

  const root = Command.make("tractorbeam").pipe(
    Command.withSubcommands([run, query, plan, inspect]),
  );

  return yield* Command.runWith(root, { version })(args);
});

const { version } = createRequire(import.meta.url)("../../package.json") as { version: string };

const NodeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, NodeStdio.layer, NodeTerminal.layer),
  ),
);

cli.pipe(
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
