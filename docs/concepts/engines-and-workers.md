# Engines and workers

The **engine** keeps the data and decides which work to run. A **worker** runs your TypeScript functions and writes to your destinations. They can share a process or run on different machines. Moving a function closer to a model doesn't change the query that calls it.

## What happens when work is assigned?

Suppose two functions share a model account with room for one more request. Both have work waiting. If each worker checks the limit independently, both can start and exceed it. Give the functions the [same resource](../reference/engines.md#share-a-quota-across-functions) so the engine decides which request can start.

An **assignment** gives a worker permission to run one physical call. That call can contain several inputs. If the worker embeds ten documents together, it occupies one slot and spends the estimated tokens for all ten. When the worker reports the results, the slot becomes available. The tokens stay spent.

If the worker loses its connection after sending the request, the model may still finish and bill you. Once the assignment expires, the engine rejects a late result. A [retry](replay-and-retry.md) needs fresh capacity. Check [physical calls](../reference/fn.md#inspect-missing-results) to see which inputs ran together and whether the engine recorded a reply.

## Decide what must survive a restart

Restarting a worker leaves the engine's records intact. Restarting the engine raises two separate questions: can it reuse yesterday's answers, and does it remember how much of the current quota it has spent? [Check both guarantees](../reference/engines.md#storage-and-recovery) before running a backfill against a live account.

## Decide who can open a connection

If your code can reach every dependency from one process, run the worker there. You don't need an HTTP service.

Suppose your model runs on a private network that allows outbound requests but won't accept incoming connections. You can put a worker on that network and have it ask the host for work. The worker calls the model locally and reports the answer to the host. The host never needs to open a connection into your network.

The arrows show who opens each connection:

> **Outbound worker** → **Assignment host**
>
> **Outbound worker** → **Private model**

On a platform that starts your code only when an HTTP request arrives, there's no long-running worker to ask for assignments. Run a **forwarder** in a process that can stay online. It asks the host for work, sends the input to your HTTP handler and reports the result on the handler's behalf.

> **Forwarder** → **Assignment host**
>
> **Forwarder** → **HTTP worker** → **Model**

In both setups you control authentication and access to the model. Protect the assignment service as well as any worker endpoint. Neither provides authentication by default.

See [Worker](../reference/worker.md) for the wiring and [Recover after a failure](../recovery.md) for what happens when a connection drops.
