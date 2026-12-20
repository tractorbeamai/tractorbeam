# Who uses Tractorbeam?

Tractorbeam is an efficient runtime for continuous computation over unstructured data. The people we expect to use it have a growing collection of conversations, documents or agent traces. They need to keep answers current, and getting those answers costs enough that repeating work matters.

These **user profiles** are working hypotheses based on our examples and product design. Choose a profile by the decision someone faces. One engineer at a small company might make all four decisions in a week.

| When the reader asks… | Start with… |
| --- | --- |
| Can I ship this feature without building a data platform? | [AI application engineer](ai-application-engineer.md) |
| Can we afford to run this on every trace? | [AI infrastructure or ML engineer](ai-infrastructure-engineer.md) |
| Will the result stay correct as records change? | [Data engineer](data-engineer.md) |
| What happens when a worker or destination fails? | [Backend or platform engineer](platform-engineer.md) |

Our working assumption is that the **AI application engineer** is the first reader of the overview and getting started guide. They already know how to call a model. Give them a reason to keep reading before asking them to learn a query API.

For example, a leasing assistant says it moved a tour. The conversation is over, but the bookings keep changing. Can you flag a double booking as soon as it appears, clear the flag when someone fixes it and pay to read the conversation only once? That question gives the reader a reason to care about joins, changing results and shared inference.
