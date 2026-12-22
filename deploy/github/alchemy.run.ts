import * as GitHub from "@alchemy.run/github";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "tractorbeam-pipelines-github",
  { providers: GitHub.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // Removing the stack must not remove the branch restriction that npm relies on.
    const npm = yield* GitHub.Environment("Npm", {
      owner: "tractorbeamai",
      repository: "tractorbeam",
      name: "npm",
      deploymentBranchPolicy: { customBranchPolicies: ["main"] },
    }).pipe(Alchemy.RemovalPolicy.retain());

    return { url: npm.htmlUrl };
  }),
);
