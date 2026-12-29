# Run a classifier in a private Cloudflare Worker

Use a private Worker when you want to give the classifier access to Workers AI while keeping the pipeline's data in a Durable Object. This example classifies tool errors from agent traces and keeps a running count of causes per tool. The object sends each new error message directly to the classifier over a service binding. The classifier doesn't poll for work or need a public URL.

```text
client → Api → TriageObject → Classifier → Workers AI
                   ↓
                 SQLite
```

The arrows show who initiates each request. The [API](src/Api.ts) sends every batch to the same [Durable Object](src/TriageObject.ts). The object uses `WorkerHttp.layerProtocol` to call the [classifier](src/Classifier.ts), which serves the [pipeline's](src/Triage.ts) functions with `WorkerHttp.toHttpEffect`. Only the classifier has the Workers AI binding. The service binding determines where requests go, so you don't need a DNS record for `classifier.internal`.

## Run it locally

Use Node.js 24.11.1 or newer on the 24.x line, or Node.js 25.1 or later. Run these commands in this example's directory. You don't need a Cloudflare account to install or typecheck it.

```sh
npm install
npm run check
```

To run the example, you need a Cloudflare account on the Workers Paid plan for Thinking Machines' Inkling 2 Small. The Workers and Durable Object run locally, but Workers AI calls go to Cloudflare and can incur charges.

```sh
npx alchemy profile edit --add Cloudflare
npm run dev
```

In a second terminal, set `URL` to the local API address Alchemy prints. If you already set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, you can skip the profile command.

## Deploy it

The classifier is private, but the API accepts unauthenticated requests that can incur model charges. Restrict access before exposing it to other callers. Run `npx alchemy deploy` and set `URL` to the deployed API URL. Run `npx alchemy destroy` to remove the stack.

## Test a real deployment

```sh
npm run test:deploy
```

The [test](test/Deploy.test.ts) deploys both Workers to your Cloudflare account under a separate `test_<user>` stage, sends failures through the private classifier, restarts the object and checks that its totals survive. It destroys the stack when it finishes, even if a check fails. If you interrupt it, run it again or run `npx alchemy destroy --stage test_<user>`. Each run takes about a minute and can incur charges.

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

On an empty database, the classifier makes two model calls if both succeed on the first attempt. The two timeouts in trace `a` share a classification but count as separate failures. The inbox keeps the first failure for each `(traceId, callIndex)` pair. Resend any subset and the counts stay the same. Send another timeout with `traceId: "a"` and `callIndex: 3` and the timeout count rises to three without another model call.

## What happens when a request fails?

The object stores failures, recorded answers and unfinished work in SQLite. If Cloudflare evicts the object, the next request reopens the pipeline and resumes unfinished calls with attempts left. If the API response never reaches you, resend the failures with their original trace IDs and call indices.

The pipeline allows three attempts per message. If the classifier finishes but the object loses the reply, the next attempt may incur another model charge. `GET /unclassified` lists messages that ran out of attempts, which `/causes` leaves out. `Failed` means the last model call reported an error. `Indeterminate` means the last attempt ended without a reply, so the outcome is unknown.
