# Agent evals

`tasks/score-forecasts` checks whether an agent can keep forecasts up to date across process restarts without paying twice for the same text. The [task](tasks/score-forecasts/instruction.md) targets the public npm release `@tractorbeam/pipelines@0.1.0-beta.1`.

## Check a trial without Docker

From the repository root, use Node 24 or 26 and a fresh app directory containing `score.ts`, `provider.ts`, package files and installed `node_modules`, without state from demonstration runs:

```sh
node evals/tasks/score-forecasts/tests/verify.mjs /path/to/app
```

The verifier runs trial code with your permissions. Use an isolated environment for untrusted code. It copies the app into a temporary directory, replaces `provider.ts` there with a client for a loopback server in the verifier, and runs `node score.ts batch.json` four times in that copy. No external provider, credentials or package installation are needed for verification.

| Batch | Forecasts so far | New calls |
| --- | --: | --: |
| Initial forecasts, including identical text at two companies | 3 | 2 |
| Overlap, two results and a new forecast with old text | 4 | 2 |
| Replay after restart | 4 | 0 |
| Two results sharing new text and a forecast reusing a result's text | 5 | 1 |

Each JSON line reports exact rows and provider inputs against expectations. Order is irrelevant; duplicates count. Exit 0 requires every comparison to pass, the requested SDK version to be installed and the SDK to load at runtime.

## Check the agent's own proof separately

The verifier measures the product. To find out whether the agent left a test that would catch a cost regression, run its test in a fresh copy with only a local stand-in. Inside the function handler, replace `await extract(text)` with two calls and return only the second answer. Run the same test from clean storage. This doubles provider requests without changing any output rows or the number of engine calls.

Record a pass only if the original test succeeds and the changed version fails specifically on excess requests. A log showing twice as many requests with exit status 0 fails this check. Report missing tests separately. Keep this score separate from the Harbor reward because the task leaves the test command and provider instrumentation to the agent.

For a paired trial, keep the model and task fixed. Give a fresh agent only the packed candidate and `start.md` in place of the public npm install. Use a candidate built from the same version as the baseline. Transfer only source, tests and package files for verification, then install the locked dependencies in a clean directory. Never give the agent the verifier or the oracle.

## Check the oracle and controls

`solution/solve.sh` installs from public npm. Run it in a new directory for each variant. The oracle should exit 0 under verification. Both controls should exit 1: `1` returns correct rows but repeats work, and `2` pays once but reports misses as met.

```sh
task=evals/tasks/score-forecasts
for variant in '' 1 2; do
  app=$(mktemp -d)
  SOLVE_WRONG="$variant" bash "$task/solution/solve.sh" "$app" || exit 1
  status=0
  node "$task/tests/verify.mjs" "$app" || status=$?
  echo "${variant:-oracle}: $status"
done
```

## Run with Harbor

Harbor builds `environment/Dockerfile` with Docker Compose. Rewardkit runs the same Node verifier as one all-pass criterion because each batch depends on the preceding ones. Lint excludes `shared-verifier` because the verifier runs in the trial container.

```sh
uv tool install 'harbor==0.27.0'
harbor lint --ignore shared-verifier evals/tasks/score-forecasts
harbor run -y -p evals/tasks/score-forecasts -a oracle -e docker
SOLVE_WRONG=1 harbor run -y -p evals/tasks/score-forecasts -a oracle -e docker
SOLVE_WRONG=2 harbor run -y -p evals/tasks/score-forecasts -a oracle -e docker
```
