# SDK documentation

## Teach people how to build with Tractorbeam

- Write for application developers and the people who deploy and operate their applications. Explain the guarantees they can rely on, the decisions they need to make and the consequences of those decisions. Give them enough understanding to predict results, reason about costs, diagnose failures and operate their applications confidently.
- Keep execution strategies, physical representations, optimization algorithms and internal coordination protocols out of application documentation. Ask: if Tractorbeam replaced this implementation tomorrow while preserving its behavior, would the reader need to change anything? If not, explain the behavior instead.
- Be generous with explanations of the programming model. Show when work starts, which answers can be reused, what can run again and how to inspect usage. Document real limits that affect deployment, cost or correctness without turning the current implementation into a promise.
- Keep engine development material in the engineering documents at the repository root. Don't add engine developer pages to `docs/`, even for internal or future use. Don't direct customers to planning notes, internal source files or engine implementation examples. An SDK export alone doesn't make something part of the application API.

## Who the docs are for

The first reader is an application engineer who already calls a model from TypeScript and has a growing collection of documents, conversations or agent traces. Don't assume a background in databases or Effect. Pick the one question a page answers:

- Application engineer: can I ship this feature without building a data platform?
- ML or infrastructure engineer: can we afford to run this on every trace?
- Data engineer: will the result stay correct as records change?
- Platform engineer: what happens when a worker or destination fails?

Show evidence for that question: an item entering and leaving a result, a count of model calls, the rows before and after a correction, or one failure followed through recovery.

## Writing and review

- Write for clarity. Brevity has no value on its own. Keep the context, reasoning and examples a reader needs to understand how something works and why they would use it. Before shortening a passage, identify what the edit makes clearer.
- When writing or reviewing a page, read the [before-and-after examples](../.agents/docs-writing.md) for style. Write for someone encountering the idea for the first time. Explain the problem that gives rise to an abstraction and the reasoning that connects each step to its result.
- [What is Tractorbeam?](README.md) is the single entry point. Preserve the approved opening through “Why Tractorbeam?” verbatim unless the user asks to revise it. Define Tractorbeam, list workloads readers recognize, quantify the cost of repeated work and explain what the runtime handles. Only then show how it works with one example.
- Start with the general idea in the reader's language. Give the example a job: show a distinction, a failure or a result the reader can check. Keep sample IDs, invented dialogue and exact counts out of definitions and headings.
- In Getting started, build one program from the first run through the last. Give each change a heading, a small diff against the previous step and an observable result. Let readers who already ran the example pick up where they left off.
- Concepts teach a design decision. Explain what changes, what stays the same and when to choose a different approach. A reader should be able to apply the idea to a different workload. Link to a guide to try it and the reference for the contract.
- Guides solve a task. Connect the outcome the reader wants to how Tractorbeam helps them achieve it. Explain what Tractorbeam handles and what the reader implements. Use complete programs or locate snippets in a runnable example. Show what happens when an input changes or a dependency fails.
- Reference pages help readers look up an operation. Give its purpose, an example that shows how to use it, then options, defaults, guarantees and limits. Link to the concept for the design discussion.
- Use a flow for dependencies, a timeline for execution and a before/after table for changes to rows. Keep diagrams readable in plain Markdown. Label arrows so readers know whether they show data flow or who initiates a connection.
- Show the evidence that resolves the likely misunderstanding: an inferred type beside a query, rows before and after an update, or a timeline for replay. Count rows, logical calls and physical work separately.
- Check claims against the SDK and the relevant engines. Distinguish a declared option from an enforced one. Run the assembled examples, check the stated results and follow links from the landing page before shipping.
