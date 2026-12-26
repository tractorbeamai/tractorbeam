# Tractorbeam examples

Copy one directory into your own project. With Node.js 24 or later, run these commands inside the copy:

```sh
npm install
npm run dev
```

## Run without credentials

| Example | What to look for |
| --- | --- |
| [Trace mining](trace-mining/src/TraceDemo.ts) | Compare the number of traces with the number of model inputs. |
| [Failures](failures/src/Failures.ts) | Run `npm run dev -- recovery.db` twice. The counts stay the same and the classifier runs only the first time. |
| [Search](search/src/Search.ts) | Watch an out-of-order edit arrive without overwriting a newer revision. |
| [Tour audit](tour-audit/src/TourDemo.ts) | Watch a double booking enter and leave the review queue. |
| [Analytics](analytics/src/Demo.ts) | Feed a stream into a pipeline and inspect the failures it flags. |
| [GitHub triage](github-triage/src/Triage.ts) | Follow the open backlog as sample webhooks arrive. |

## Run with a provider

These examples can incur charges. Follow the linked setup instructions before running them.

| Example | What it does | Account or keys |
| --- | --- | --- |
| [Predictions](predictions/README.md) | Compare sales forecasts with the next annual report. | Reducto and OpenAI |
| [Context](context/README.md) | Find the pages that mention a company or product. | Reducto and OpenAI |
| [Product reviews](product-reviews/README.md) | Find features that buyers both praise and criticize. | OpenAI |
| [Durable Object](cloudflare-do/README.md) | Classify tool errors in one Durable Object. | Cloudflare Workers AI |
| [Push workers](cloudflare-push-workers/README.md) | Send classification work to a separate Worker. | Cloudflare Workers AI |
| [Vercel worker](vercel-worker/README.md) | Send classification work from a Durable Object to a Vercel Function. | Cloudflare and Vercel |
| [Modal worker](modal-worker/README.md) | Send classification work from a Durable Object to an open model on a Modal GPU. | Cloudflare and Modal |
