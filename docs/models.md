# Use your own classifier

Suppose your dashboard shows a spike in timeouts. You want to open the traces behind that number. If you ask a model to classify the messages again, you'll pay for a second pass, and you might even get a different list of timeouts.

In this guide you'll connect your model client to a Tractorbeam function called `Classify`. One query uses `Classify.call(f.message)` to group failures by reason. Another uses the same expression to find the trace IDs for timeouts. Because both queries [share the same classifications](concepts/functions-and-shared-work.md), you can go from a count to the traces that explain it without asking the model again.

## Connect a function that returns a promise

Run `npm install` and `npm run dev` inside a copy of `examples/failures`. The [dashboard](../examples/failures/src/Failures.ts) uses a local function with the same contract as a model client: `classify(message: string): Promise<"timeout" | "other">`.

Look for the two `classify` lines in the output. There are three traces, but `a` and `c` both say `Request timed out`. The classifier only sees the message, so it can answer once for both traces.

What if you also want to recognize a stalled gateway as a timeout? Change the message for trace `c` to `Gateway stalled` and run the program again. The original classifier looks for the words `timed out`, so only `a` qualifies.

To try a different rule without sending data anywhere, replace `ModelLive` near the end of the file. This stand-in treats every message in the sample except the permission error as a timeout:

```ts
const ModelLive = Layer.succeed(Model, {
  classify: (message) => Promise.resolve(message.includes("denied") ? "other" : "timeout"),
});
```

Run the command again. You should see three classifications because the messages are now distinct. The dashboard counts two timeouts, and the second query returns `a` and `c`. You changed how the application answers the question without editing either query.

To use your client, import its `classify` function and pass `Layer.succeed(Model, { classify })`. If the method uses `this`, call it through `classify: (message) => client.classify(message)`. Keep credentials where the [worker](reference/worker.md) runs. Start in memory with synthetic messages: the view starts work as soon as you send data.

## Distinguish a failed request from a negative answer

When the classifier returns `other`, it has ruled out a timeout. When the request fails, you don't know whether the session timed out. To keep that distinction in your results, `Classify` wraps the promise with `Effect.tryPromise` and turns a rejection into a declared failure.

Try returning `Promise.reject(new Error("offline"))` for `Permission denied`. The `other` group disappears. To see why, add this inside `program` just before `analytics.snapshot(Totals)`:

<!-- prettier-ignore -->
```ts
  const calls = yield* analytics.evaluate(Query.from(Classify.logicalCalls).select((c) => c));
  yield* Console.log(calls);
```

Look for `input: 'Permission denied'`. Its `status._tag` is `Failed`, and `status.error` tells you why. The dashboard counts only successful classifications, so its totals now cover two of the three traces. You can inspect the missing classification this way without calling the provider.

The demo makes one attempt. If your client can fail temporarily, [set a retry policy](reference/fn.md#declaration-options) before sending data. Running the query again can reuse the recorded failure.

## Decide when to ask again

Suppose you've improved your classifier and deployed a new version. What should happen to the millions of messages you've already classified?

You might want to continue using the existing classifications and apply the new model only to messages you haven't seen before. Or you might want to reclassify your entire history so that every result reflects the new definition.

Those choices can have very different costs.

Tractorbeam identifies a call by its function, version and key. Changing the TypeScript implementation of a function doesn't automatically invalidate its previous answers. If you want a new version of your classifier to produce fresh answers, [change the function's `version`](reference/fn.md#ask-again-with-a-new-version).

The example starts with empty memory on every run. With [persistent storage](reference/engines.md#choose-local-storage), recorded answers survive a restart. Here's how to predict which edits will cause more work:

| Change | What happens to an existing answer? |
| --- | --- |
| Add another dashboard using the same function and input | It can reuse the answer. |
| Replace a provider or edit a `Fn` handler without changing its input or key | It can still reuse the old answer. |
| Change a function's `version` | The next query needs a fresh answer for every input. |
| Edit an `Ai.generateObject` prompt | The next query needs a fresh answer, even with `key: "input"` or an explicit field list. |

A new `version` replaces the old answers everywhere the function is used. To compare two models side by side instead, pass `{ message, model }` to the function and make the handler use the requested model. Keep `traceId` outside the input if it doesn't affect the answer. Start with fresh storage when changing the input schema. Tractorbeam doesn't migrate stored declarations.

## Estimate a backfill before you run it

Start with the number of distinct messages you'll ask the new version to classify. In the original sample, before you edited `c`, the three traces needed just two answers. Reclassifying all three with a new version takes two first attempts. Adding another dashboard over the same version adds none. For a larger dataset, [measure provider inputs and retries](trace-mining.md#check-the-inference-cost) separately from billed tokens.

Before you commit to the full backfill, try the change on a small sample with a local stand-in for your provider. Keep the pipeline's history between runs so you can see which answers it reuses. Count calls as well as checking the answers: the new classifier may return exactly the same labels even when it runs on every input. See [Ai](reference/ai.md#choose-when-a-prompt-edit-needs-a-fresh-answer) for how prompt edits affect reuse.
