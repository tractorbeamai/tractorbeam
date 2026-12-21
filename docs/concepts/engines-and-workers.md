# Engines and workers

The **engine** keeps the data and decides which work to run. A **worker** runs your TypeScript functions and writes to your destinations. They can share a process or run on different machines. Moving a function closer to a model doesn't change the query that calls it.

## Decide what must survive a restart

When you're trying out a query, it's useful to start with a clean slate each time you run the program. The in-memory engine gives you that behavior. When the process exits, the next run has no record of the input you sent or the answers you received.

Once you've paid to process a collection of documents, you probably want to keep that work. For a local pipeline, use SQLite. Reopen the same named pipeline with the same file and the engine can reuse recorded answers and resume pending work. Run one writer per pipeline and file.

The engine can keep that same SQLite history when it calls a worker over HTTP. If the worker has to initiate the connection instead, use the experimental assignment queue. Its host keeps the history in memory. You can restart a worker without losing the host's records, but restarting the host loses that history.

## Decide who can open a connection

If your code can reach every dependency from one process, run the worker there. You don't need an HTTP service.

Suppose your model runs on a private network that allows outbound requests but won't accept incoming connections. You can put a worker on that network and have it ask the host for work. The worker calls the model locally and reports the answer to the host. The host never needs to open a connection into your network.

The arrows show who opens each connection:

> **Outbound worker** → **Assignment host**
>
> **Outbound worker** → **Private model**

On a platform that starts your code only when an HTTP request arrives, the engine can send work directly to your handler. For example, a Cloudflare Durable Object can store classifications in SQLite and call a private Worker whenever it needs a new answer. Only the Worker needs access to the model.

> **Engine** → **HTTP worker** → **Model**

In both setups you control authentication and access to the model. Protect the assignment service as well as any worker endpoint. Neither provides authentication by default.

See [Worker](../reference/worker.md) for the wiring and [Recover after a failure](../recovery.md) for what happens when a connection drops.
