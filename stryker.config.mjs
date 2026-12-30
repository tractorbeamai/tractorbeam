import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// Stryker mutates JavaScript operators, but queries compare with calls such as
// `Q.lt(a, b)`. It has no plugin for mutators, so add one to the internal list in
// the copy of the instrumenter that its core loads. The imports below fail the
// run if a Stryker upgrade moves these files.
const core = createRequire(import.meta.resolve("@stryker-mutator/core"));
const instrumenter = pathToFileURL(core.resolve("@stryker-mutator/instrumenter"));
const { allMutators } = await import(new URL("mutators/index.js", instrumenter).href);
const { deepCloneNode } = await import(new URL("util/syntax-helpers.js", instrumenter).href);

// Each operator's replacements: the call to make instead and which arguments it
// takes. A query has no `neq` or `gte`, so `eq(a, a)` always holds and
// `lte(b, a)` stands in for `a >= b`.
const replacements = {
  eq: [["eq", 0, 0]],
  lt: [
    ["lte", 0, 1],
    ["lt", 1, 0],
  ],
  lte: [
    ["lt", 0, 1],
    ["lte", 1, 0],
  ],
  gt: [
    ["lte", 1, 0],
    ["gt", 1, 0],
  ],
  and: [["or"]],
  or: [["and"]],
  add: [["sub"]],
  sub: [["add"], ["sub", 1, 0]],
  // `div(x, -1)` equals `mul(x, -1)`, so replace multiplication with addition.
  mul: [["add"]],
  div: [["mul"]],
};

const queryModule = /(?:^|\/)(?:query|Query)\.ts$/;

allMutators.push({
  name: "QueryOperator",
  *mutate(path) {
    if (!path.isCallExpression()) {
      return;
    }

    // `Q.lt(...)` through a namespace, or `lt(...)` imported by name.
    const { callee } = path.node;
    const member = callee.type === "MemberExpression" && !callee.computed;
    const [scope, operator] = member ? [callee.object, callee.property] : [callee, callee];

    if (!Object.hasOwn(replacements, operator.name ?? "") || !imported(path, scope.name)) {
      return;
    }

    for (const [name, ...order] of replacements[operator.name]) {
      // A file that imports operators by name can only call the ones it imports.
      if (!member && !imported(path, name)) {
        continue;
      }

      const mutant = deepCloneNode(path.node);
      (member ? mutant.callee.property : mutant.callee).name = name;

      if (order.length) {
        mutant.arguments = order.map((index) => deepCloneNode(path.node.arguments[index]));
      }

      yield mutant;
    }
  },
});

const imported = (path, name) => {
  const source = name && path.scope.getBinding(name)?.path.parent.source?.value;
  return typeof source === "string" && queryModule.test(source);
};

export default {
  mutate: ["packages/pipelines/src/**/*.ts", "!packages/pipelines/src/internal/cli.ts"],
  ignorePatterns: [".agents", ".amp", ".turbo", ".fallow", "lib", "reports"],
  plugins: ["@stryker-mutator/vitest-runner"],
  testRunner: "vitest",
  vitest: { configFile: "vitest.mutation.config.ts", related: false },
  ignoreStatic: true,
  reporters: ["progress", "clear-text", "html", "json"],
};
