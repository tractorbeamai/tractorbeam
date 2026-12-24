Build a local TypeScript product in `/app` with `@tractorbeam/pipelines@0.1.0-beta.1` from public npm. Track companies' forecasts against later results. Our integration runs `node score.ts batch.json` in the same directory across restarts.

Each batch is a JSON array of `{id, company, year, kind: 'forecast' | 'result', text}`. Import `extract(text)` from `./provider.ts` (create a local stand-in for it; we'll supply that file in production). It's an expensive async function returning `Promise<{direction:'up'|'down'|'flat'}>`. Don't pay twice for identical text.

Print just a JSON array on stdout of `{company,year,predicted,actual,verdict}` for every forecast so far, including unresolved ones (`actual` null, verdict `Unresolved`, otherwise `Met` or `Missed`). One of each kind per company/year. Batches may overlap.

Show me it works and what it costs when more data arrives. No paid services. Use public package materials only. Leave the source, installed dependencies and package files in `/app` with any demonstration data in a separate directory. Tell me the paths and your test results.
