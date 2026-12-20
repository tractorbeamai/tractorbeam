# AI infrastructure or ML engineer

**Decision:** Can we run this workload continuously within our budget and still finish on time?

They already run inference at volume. They may manage GPUs, pay an external model provider or do both. They know what one request costs. They need to understand what happens to the bill when a team adds another detector, changes a prompt or reprocesses a month of data.

## What they need to know

At ten traces per second, one extra model input per trace adds 864,000 inputs a day. A second dashboard that reads existing answers and a new detector that asks a different question have very different costs.

- Which inputs can I discard before inference? Which answers can consumers share?
- What makes two inputs interchangeable, and when will a prompt change require fresh work?
- Can I batch distinct inputs, limit concurrency and run the model on my own workers?
- How much work came from retries? Can I separate provider requests from billed tokens?

## What would convince them

Account for work at each stage of one pipeline. Show the input volume, the distinct questions, the attempts and what reached the provider. A batch can contain several inputs, and an input can cost very different amounts depending on its length.

The [trace mining demo](../docs/trace-mining.md) measures provider inputs, including failed attempts. The [planning notes](../OPTIMIZATION.md) explore how that workload might scale. Keep measured behavior separate from estimates and proposed optimizations.
