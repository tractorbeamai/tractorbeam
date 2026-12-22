# Run a classifier in a private Cloudflare Worker

> **This example doesn't run yet.** The Workers runtime limits a SQL expression to a depth of 100, and the engine's queries exceed it. The first request fails with `Expression tree is too large (maximum depth 100)`. The rest of this page describes the deployment the code declares.

Use a private Worker when you want to give the classifier access to Workers AI while keeping the pipeline's data in a Durable Object. This example classifies tool errors from agent traces and keeps a running count of causes per tool. The object sends each new error message directly to the classifier over a service binding. The classifier doesn't poll for work or need a public URL.

```text
client → Api → TriageObject → Classifier → Workers AI
                   ↓
                 SQLite
```

The arrows show who initiates each request. The [API](src/Api.ts) sends every batch to the same [Durable Object](src/TriageObject.ts). The object uses `WorkerHttp.layerProtocol` to call the [classifier](src/Classifier.ts), which serves the [pipeline's](src/Triage.ts) functions with `WorkerHttp.toHttpEffect`. Only the classifier has the Workers AI binding. The service binding determines where requests go, so you don't need a DNS record for `classifier.internal`.

## Deploy it

You need a Cloudflare account on the Workers Paid plan for Thinking Machines' Inkling 2 Small. The classifier is private, but the example API accepts unauthenticated requests that can trigger model calls. Restrict access to the API before exposing it to other callers.

From the workspace root:

```sh
pnpm install
cd examples/cloudflare-push-workers
pnpm alchemy profile edit --add Cloudflare
pnpm alchemy deploy
```

Set `URL` to the API URL printed by [Alchemy](https://alchemy.run). To run the stack locally instead, use `pnpm alchemy dev` and set `URL` to the local API address it prints. Workers AI calls still go to Cloudflare and can incur charges. Use `pnpm alchemy destroy` to remove the deployed stack when you're finished.

## Try it

Send three failures, two with the same message. The API waits for classification to finish or exhaust its retry budget before it responds.

```sh
curl -X POST "$URL/failures/page-1" -H 'content-type: application/json' -d '[
  {"traceId": "a", "tool": "http", "message": "Request timed out after 30s"},
  {"traceId": "b", "tool": "fs", "message": "Permission denied: /etc/shadow"},
  {"traceId": "c", "tool": "http", "message": "Request timed out after 30s"}
]'

curl "$URL/causes"
# [{"tool":"http","cause":"timeout","failures":2},{"tool":"fs","cause":"permission","failures":1}]
```

On an empty database, the classifier makes two model calls if both succeed on the first attempt. The two timeouts share a classification but count as separate failures. Send the same request again with `page-1` and the totals stay the same. Change the batch ID to `page-2` and the counts double without any new model calls.

## What happens when a request fails?

The object stores batch IDs, recorded answers and unfinished work in SQLite. If Cloudflare evicts the object, the next request reopens the pipeline and resumes unfinished calls with attempts left. If the API response never reaches you, resend the same batch with the same ID.

The pipeline allows three attempts per message. If the classifier finishes but the object loses the reply, the next attempt may incur another model charge. `GET /unclassified` lists reported classification failures. If the last attempt ends without a reply, the outcome is unknown and the message appears in neither list.
