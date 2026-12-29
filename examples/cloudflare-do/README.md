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
- **The object calls Workers AI through a binding.** There are no model API keys to manage. The object sends the classifier's output schema through Workers AI's [JSON mode](https://developers.cloudflare.com/workers-ai/features/json-mode/). `Ai.generateObject` checks that the answer names one of the five causes. An invalid answer fails the attempt.
- **The Worker routes HTTP.** It decodes requests and calls the object.

## Run it locally

Use Node.js 24.11.1 or newer on the 24.x line, or Node.js 25.1 or later. Run these commands in this example's directory. You don't need a Cloudflare account to install or typecheck it.

```sh
npm install
npm run check
```

To run the example, you need a Cloudflare account on the Workers Paid plan for Thinking Machines' Inkling 2 Small. The Worker and Durable Object run locally, but Workers AI calls go to Cloudflare and can incur charges.

```sh
npx alchemy profile edit --add Cloudflare
npm run dev
```

In a second terminal, set `URL` to the local API address Alchemy prints. If you already set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, you can skip the profile command.

## Deploy it

The API accepts unauthenticated requests that can incur model charges. Restrict access before exposing it to other callers. Run `npx alchemy deploy` and set `URL` to the Worker's deployed URL. Run `npx alchemy destroy` to remove the stack.

## Test a real deployment

```sh
npm run test:deploy
```

The [test](test/Deploy.test.ts) deploys the stack to your Cloudflare account under a separate `test_<user>` stage, sends failures through Workers AI, restarts the object and checks that its totals survive. It destroys the stack when it finishes, even if a check fails. If you interrupt it, run it again or run `npx alchemy destroy --stage test_<user>`. Each run takes about a minute and can incur charges.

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

`GET /unclassified` lists messages that ran out of attempts. `Failed` means the last model call reported an error. `Indeterminate` means the last attempt ended without a reply, so the outcome is unknown. Both are missing from `/causes`, so check this list before trusting the totals.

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
