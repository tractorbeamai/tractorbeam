# Run a classifier on your own GPU model in Modal

Use Modal when you want a pipeline to call a model you host, such as an open or fine-tuned one, without keeping a GPU running all day. This example classifies tool errors from agent traces and keeps a running count of causes per tool. A Cloudflare Durable Object owns the pipeline and its data. It sends each new error message to a Modal Function, which runs [Qwen3-4B](https://huggingface.co/Qwen/Qwen3-4B) with vLLM on an L4 GPU.

```text
client → Api → TriageObject → Modal Function → vLLM
                   ↓                              ↓
                 SQLite                     Modal Volume
```

The arrows show who initiates each request. The [object](src/TriageObject.ts) uses `WorkerHttp.layerProtocol` to call the [server](src/ClassifierServer.ts), which serves the [pipeline's](src/Triage.ts) functions with `WorkerHttp.toHttpEffect`. Both the server and vLLM run in one container, so prompts and answers for the model never leave it. A Modal Volume keeps the model's weights between containers.

The engine can't run in the function itself: it needs one long-lived writer and a SQLite file. Modal Volumes don't support file locking, and the last write to a file wins.

The function has a public URL, but Modal rejects requests without a proxy token, before they can start a GPU. [Alchemy creates](src/Classifier.ts) the token, limits it to this example's Modal environment and gives it to the object.

## Set it up

Use Node.js 24.11.1 or newer on the 24.x line, or Node.js 25.1 or later. Run these commands in this example's directory. You don't need an account to install or typecheck it.

```sh
npm install
npm run check
```

To run the example, you need a Cloudflare account and a Modal account. Create a [Modal token](https://modal.com/settings/tokens), then set:

- `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`: the token's two parts.
- `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, or run `npx alchemy profile edit --add Cloudflare`.

`npm run dev` runs the API and object on your machine. It still deploys the function to Modal, where requests start a GPU.

## Deploy it

The API accepts unauthenticated requests that can start a GPU. Restrict access before exposing it to other callers. Run `npx alchemy deploy` and set `URL` to the deployed API URL. The first deploy takes a few minutes while Modal installs vLLM. Later deploys keep the stored weights, unless you pass `--force`, which replaces the volume. Run `npx alchemy destroy` to remove the Cloudflare resources and the Modal environment, including the stored weights.

## Use your own model

Change `model` and `revision` in [ClassifierServer.ts](src/ClassifierServer.ts) to a Hugging Face model that vLLM can serve, and `gpu` in [Classifier.ts](src/Classifier.ts) to one with enough memory. `--max-model-len` caps the prompt and answer at 8,192 tokens together; lower it for a model with a shorter context.

For a private or gated model, set `HF_TOKEN` when you deploy and add `HF_TOKEN: Config.Redacted("HF_TOKEN")` to `env` in [Classifier.ts](src/Classifier.ts), with `Config` from `effect/Config`. Alchemy stores it as a Modal Secret. Never write the token in the file.

An answer that's already recorded isn't computed again when you change the model.

## Test a real deployment

```sh
npm run test:deploy
```

The [test](test/Deploy.test.ts) deploys to both accounts under a separate `test_<user>` stage, sends failures through the function, restarts the object and checks that its totals survive and it can still classify. It also checks that Modal rejects a request without a token. It destroys everything when it finishes, even if a check fails. If you interrupt it or cleanup fails, run it again or run `npx alchemy destroy --stage test_<user>`. Each run uses a GPU for several minutes.

## Try it

Send three failures. `callIndex` is the tool call's position in its trace. The API returns `204 No Content` once classification finishes or runs out of attempts. The first request can take a few minutes while a container starts and downloads the model:

```sh
curl -X POST "$URL/failures" -H 'content-type: application/json' -d '[
  {"traceId": "a", "callIndex": 1, "tool": "http", "message": "Request timed out after 30s"},
  {"traceId": "b", "callIndex": 1, "tool": "fs", "message": "Permission denied: /etc/shadow"},
  {"traceId": "a", "callIndex": 2, "tool": "http", "message": "Request timed out after 30s"}
]'

curl "$URL/causes"
# [{"tool":"http","cause":"timeout","failures":2},{"tool":"fs","cause":"permission","failures":1}]
```

The two timeouts share one classification, so the function makes two model calls if both succeed on the first attempt.

## What happens during a cold start?

The function stops its container after two idle minutes, so you stop paying for the GPU. Modal holds the next request while a new container loads the model. Set `minContainers: 1` in [Classifier.ts](src/Classifier.ts) to keep one running instead.

Cloudflare ends the object's request to Modal if no response arrives within 125 seconds. Each attempt therefore gives up after two minutes, and the pipeline tries again while the container keeps loading. Six attempts allow about 12 minutes, longer than the 10 minutes a container has to start. If your model needs more, raise `startupTimeout` in [Classifier.ts](src/Classifier.ts), the number of health checks in [ClassifierServer.ts](src/ClassifierServer.ts) and `maxAttempts` in [Triage.ts](src/Triage.ts). Leave the two-minute `timeout` alone.

If vLLM exits while it's starting, the server stops its container, Modal starts another and the pipeline keeps trying. A model that can never start, such as one too large for the GPU, uses up the attempts. Check the function's logs in Modal if `/unclassified` lists messages as `Indeterminate`.

This example uses a Modal Function because a Modal Server answers `503` until a container is ready, which would use up the attempts in seconds.

## What happens when a request fails?

The object stores failures, recorded answers and unfinished work in SQLite. It tries again when a model call fails, the connection to the function drops or Modal returns `502`, `503` or `504`. Modal may still run a request that the pipeline gave up on, so one message can use the GPU more than once.

`GET /unclassified` lists messages that ran out of attempts, which `/causes` leaves out. `Failed` means the last model call reported an error. `Indeterminate` means the last attempt ended without a reply, so the outcome is unknown.

If Modal answers with any other HTTP error, such as `401` or `500`, the classification stops and the API returns an error. Later sends of that message fail too until the object restarts. Fix the cause, then redeploy. The next request resumes any classification with attempts left.

If vLLM crashes while it's serving, requests get `500` for a few seconds until Modal stops the container. You don't need to redeploy for those: Cloudflare unloads the object once it's idle, and the next request restarts it and resumes them.
