# Run a classifier in a Vercel Function

Use a Vercel Function when your model code already lives on Vercel but your pipeline needs storage that outlasts a request. This example classifies tool errors from agent traces and keeps a running count of causes per tool. A Cloudflare Durable Object owns the pipeline and its data. It sends each new error message to the function, which calls a model through Vercel AI Gateway.

```text
client → Api → TriageObject → Vercel Function → AI Gateway
                   ↓
                 SQLite
```

The arrows show who initiates each request. The [object](src/TriageObject.ts) uses `WorkerHttp.layerProtocol` to call the [function](src/ClassifierHandler.ts), which serves the [pipeline's](src/Triage.ts) functions with `WorkerHttp.toWebHandler`. The engine can't run in the function itself: it needs one long-lived writer and a SQLite file that survives between requests.

Two credentials protect the calls, and you create neither:

- The function has a public URL, so it rejects requests without a secret that [Alchemy generates](src/Classifier.ts) and gives to both sides.
- Vercel adds a short-lived project token to each request. The function passes it to AI Gateway, so you don't need a model key.

## Set it up

Use Node.js 24.11.1 or newer on the 24.x line, or Node.js 25.1 or later. Run these commands in this example's directory. You don't need an account to install or typecheck it.

```sh
npm install
npm run check
```

To run the example, you need a Cloudflare account and a Vercel account with AI Gateway credit. Create a [Vercel token](https://vercel.com/account/settings/tokens), then set:

- `VERCEL_TOKEN`: the token.
- `VERCEL_TEAM_ID`: the team that owns the project. Omit it to use your account's default team.
- `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, or run `npx alchemy profile edit --add Cloudflare`.

`npm run dev` runs the API and object on your machine. It still deploys the function to Vercel, and its model calls can incur charges.

## Deploy it

The API accepts unauthenticated requests that can incur model charges. Restrict access before exposing it to other callers. Run `npx alchemy deploy` and set `URL` to the deployed API URL. Run `npx alchemy destroy` to remove both the Cloudflare resources and the Vercel project.

Alchemy has no Vercel provider, so [VercelProvider.ts](src/VercelProvider.ts) teaches it one resource: a project that serves a single bundled function.

## Test a real deployment

```sh
npm run test:deploy
```

The [test](test/Deploy.test.ts) deploys to both accounts under a separate `test_<user>` stage, sends failures through the function, restarts the object and checks that its totals survive. It destroys everything when it finishes, even if a check fails. If you interrupt it, run it again or run `npx alchemy destroy --stage test_<user>`. Each run can incur charges.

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

The two timeouts share one classification, so the function makes two model calls if both succeed on the first attempt.

## What happens when a request fails?

The object stores failures, recorded answers and unfinished work in SQLite. The pipeline makes up to three attempts per message. It tries again when a model call fails, the connection to the function drops or Vercel returns `502`, `503` or `504`. The function may have finished before the reply was lost, so another attempt can incur another model charge.

`GET /unclassified` lists messages that ran out of attempts, which `/causes` leaves out. `Failed` means the last model call reported an error. `Indeterminate` means the last attempt ended without a reply, so the outcome is unknown.

If Vercel answers with any other HTTP error, such as `401` or `500`, the classification stops and the API returns an error. Later sends of that message fail too until the object restarts. Fix the cause, then redeploy. The next request resumes any classification with attempts left.
