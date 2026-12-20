# Writing for someone learning Tractorbeam

## 1. Getting started: walk the reader through the first program

**Instead of:**

> `send` appends a batch to the **inbox**. The **query** keeps the trace ID and asks `Classify` for a reason. Only the message goes to the function.

**Write:**

> There are two parts to a Tractorbeam program. First, you describe the data you expect to receive and the results you want to compute. Then you run the pipeline, send it data and read the results.
>
> `Failures` is an **inbox**. It describes the shape of each failure your application sends to Tractorbeam.
>
> `Classify` is a **function**. It takes an error message and returns a reason. We're using a simple string check here, but this is where you could call a language model or run your own classifier.
>
> `classified` is a **query**. For every failure in the inbox, it keeps the trace ID and computes a reason using `Classify`.
>
> Notice that defining the query doesn't run the classifier. Tractorbeam knows which inputs the classifier needs, but it doesn't need to compute anything until you ask for the result.

## 2. Queries and results: show why someone would reuse a query

**Instead of:**

> A query describes a set of rows, including any duplicates. You can pass it to another function, build a second query from it or use it in several places. None of that runs it.

**Write:**

> A query describes how to compute a result from your data.
>
> For example, you might write a query that classifies every failed agent session, another that counts failures by reason and a third that finds the sessions affected by a particular failure.
>
> These queries have something in common: they all need to know why each session failed. You can define that computation once and use it to build the others.
>
> In Tractorbeam, queries are ordinary TypeScript values. You can assign them to variables, return them from functions and compose them into larger queries. You don't need to create an intermediate table or run one query before defining the next.

## 3. Functions: explain why the parent stops before introducing suspension

**Instead of:**

> The pages are independent, so `Fn.all` lets every branch request its missing children before the parent stops. A concurrent `Effect.all` can interrupt siblings at the first suspension.

**Write:**

> Sometimes you don't know which functions you'll need to call until your code starts running. You might need to inspect a document to decide which pages require OCR, or use the result of one model call to decide whether to make another.
>
> Tractorbeam lets you express these decisions using ordinary TypeScript control flow.
>
> When your function requests a result that isn't available yet, Tractorbeam records the dependency and suspends the function. This frees the worker to do other work while the dependency runs.
>
> Once the result is available, Tractorbeam runs the function again from the beginning. This time, the call returns the recorded answer. This is called **replay**.

## 4. Classifiers: explain the decision and its cost

**Instead of:**

> Replacing the code behind `classify` alone doesn't change a stored call's identity.

**Write:**

> Suppose you've improved your classifier and deployed a new version. What should happen to the millions of messages you've already classified?
>
> You might want to continue using the existing classifications and apply the new model only to messages you haven't seen before. Or you might want to reclassify your entire history so that every result reflects the new definition.
>
> Those choices can have very different costs.
>
> Tractorbeam identifies a call by its function and key. Changing the TypeScript implementation of a function doesn't automatically invalidate its previous answers. If you want a new version of your classifier to produce fresh answers, include the version in the function's input and key.

## 5. Recovery: explain the problem before the remedy

**Instead of:**

> Recover a pipeline by checking what the engine recorded. A lost reply can mean the operation succeeded. Use the batch ID to retry a send, function history to check a call and the delivery ID to recognize a repeated write.

**Write:**

> When your application loses its connection to Tractorbeam, it may have no way to tell whether the last batch of data was accepted. Sending it again could count the same records twice. Skipping it could leave records out of your results.
>
> The same uncertainty arises when a worker calls a model or writes to an external system. The operation might have succeeded even though the worker never received a response.
>
> Tractorbeam records the progress of these operations separately. This lets you recover an interrupted pipeline without starting the entire computation over.

## 6. Engines: show what each limit measures

This pair illustrates how to explain a distinction in `ENGINE.md`. In customer docs, explain how to measure provider usage without teaching scheduling policy.

**Instead of:**

> If you enable batching, a batch of four charges four demands under one grant. Completion releases the grant from `active` but keeps the charges in `admitted`. A retry spends again.

**Write:**

> A concurrency limit and a usage limit measure different things.
>
> Suppose your embedding provider accepts several inputs in a single request. A batch of four inputs occupies one concurrent request, but the provider may charge you for all four inputs.
>
> Tractorbeam records both. Each input creates a demand for the resource. When the scheduler allows a batch to run, those demands share a grant.
>
> To limit the number of requests running at once, count distinct grants in `active`. To measure how much work you've admitted over a period of time, query `admitted`. Completed work leaves `active` but remains in `admitted`, and retries consume additional resources.
