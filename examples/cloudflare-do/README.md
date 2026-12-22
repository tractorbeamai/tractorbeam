# Run a pipeline in a Cloudflare Durable Object

This example uses Workers AI to classify tool errors from agent traces and keeps a running count of causes per tool. One Durable Object runs the pipeline, calls the model and stores the answers in SQLite. When the same timeout appears in thousands of traces, each failure contributes to the count, but the object can reuse the first recorded classification across batches and restarts.

The [pipeline](src/Triage.ts) is ordinary Tractorbeam code with no Cloudflare imports. Only the [Durable Object](src/TriageObject.ts) that runs it knows where it is deployed.

## What gets deployed

```
client ──HTTP──▶ Worker (Api) ──RPC──▶ Durable Object "triage" ──binding──▶ Workers AI
                                        └─ SQLite: failures, classifications, pending calls
```

The arrows show who opens each connection.

- **One Durable Object runs the pipeline.** It opens `LocalPipelineEngine` over its own SQLite database. Cloudflare runs at most one instance of a named object at a time, which gives the engine the single writer it requires.
- **The object calls Workers AI through a binding.** There are no API keys to manage. `Ai.generateObject` sends the output schema through Workers AI's [JSON mode](https://developers.cloudflare.com/workers-ai/features/json-mode/), which asks the model to answer with one of the five causes. Alchemy 2.0.0-beta.88 drops the schema, so the workspace patches it in [`patches/`](../../patches) to send it in the shape each model expects. If the model can't satisfy the schema, the attempt fails and is retried.
- **The Worker routes HTTP.** It decodes requests and calls the object.

## Deploy it

You need a Cloudflare account on the Workers Paid plan for Thinking Machines' Inkling 2 Small. The example API accepts unauthenticated requests that can incur model charges. Restrict access before exposing it to other callers.

From the workspace root:

```sh
pnpm install
cd examples/cloudflare-do
pnpm alchemy profile edit --add Cloudflare   # sign in once
pnpm alchemy deploy
```

Alchemy prints the Worker's `url`. It records what it deployed in the account's Alchemy state store, so later deploys and `pnpm alchemy destroy` work from any checkout.

To run it locally instead, use `pnpm alchemy dev`. The Worker and the Durable Object run in workerd on port 1337, while Workers AI calls still go to Cloudflare. Alchemy reads `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` from the environment when both are set, so CI and agents need no profile.

## Try it

Send three failures. `callIndex` is the tool call's position in its trace. The API returns `204 No Content` once classification finishes or runs out of attempts:

```sh
curl -X POST "$URL/failures" -H 'content-type: application/json' -d '[
  {"traceId": "a", "callIndex": 1, "tool": "http", "message": "Request timed out after 30s"},
  {"traceId": "b", "callIndex": 1, "tool": "fs", "message": "Permission denied: /etc/shadow"},
  {"traceId": "a", "callIndex": 2, "tool": "http", "message": "Request timed out after 30s"}
]'

curl "$URL/causes"
# [{"tool":"http","cause":"timeout","failures":2},{"tool":"fs","cause":"permission","failures":1}]
```

On an empty database, the classifier makes two model calls if both succeed on the first attempt. The two timeouts in trace `a` share a classification but count as separate failures. The inbox keeps the first failure for each `(traceId, callIndex)` pair. Resend any subset and the counts stay the same. Send another timeout with `traceId: "a"` and `callIndex: 3` and the timeout count rises to three without another model call. If the model finishes but the object loses the reply, a retry can incur another charge.

`GET /unclassified` lists messages whose classification failed after three attempts. They're missing from `/causes`, so check this list before trusting the totals.

## What survives a restart

Cloudflare evicts an idle object from memory and restarts it when the next request arrives. The engine's records live in the object's SQLite storage, so a restart loses nothing it recorded:

| When the object stops | What happens on the next request |
| --- | --- |
| Between batches | Totals and recorded answers are intact. Nothing is recomputed. |
| While a call is running | The engine reopens and retries the call if attempts remain. The interrupted attempt counts against the budget of three. |
| Before the client got its response | Resend the failures with their original trace IDs and call indices. Each failure counts once. |

A request keeps the object running while it waits. If the client disconnects and the object is evicted, unfinished work resumes on the next request to the object, which can be any route.

## Limits

- **All traffic goes through one object.** A single object processes requests one at a time, except while it waits on the network. That's plenty for an analysis job. To scale out, give each tenant or project its own object with `getByName`, and each one gets its own pipeline and database.
- **The engine runs inside the object.** Cloudflare bills the object for the time it stays active, including time spent waiting on the model, and bills Workers AI per request.
- **Durable Object storage has a size limit per object.** See Cloudflare's [limits](https://developers.cloudflare.com/durable-objects/platform/limits/) before sending large transcripts.
