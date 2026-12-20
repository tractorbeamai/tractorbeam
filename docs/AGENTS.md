# SDK documentation

- Give each explanation one home. The overview helps readers choose a path. A concept chapter follows one example far enough to predict the result. A tutorial builds a working program. The reference owns options, defaults, errors and limits. Link between them at the decision the reader faces.
- Open on the reader's problem. Use second person and present tense. Define a term when the example first needs it. Keep implementation tradeoffs in the engineering docs unless they change what the reader observes.
- In a tutorial, introduce one change per heading. Show the smallest snippet, where it goes and what you see. Use complete files or clearly located fragments. Start from a tested example and keep names and values consistent across code, prose and diagrams.
- Show the evidence that resolves the likely misunderstanding: an inferred type beside a query, rows before and after an update, or a timeline for replay. Count rows, logical calls and physical work separately.
- Check claims against the SDK and the relevant engines. Distinguish a declared option from an enforced one. Run the assembled examples, check the stated results and follow links from the overview before shipping.
