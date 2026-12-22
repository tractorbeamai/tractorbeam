# Functions and shared work

When several queries in a pipeline call the same function, Tractorbeam can run it once and share the answer across those queries. The function's **key** tells Tractorbeam when it's safe to do that. If two inputs have the same key, the function's answer for either input must be valid for both.

## What belongs in the key?

Consider a service that translates documents. The same paragraph appears in several files. If the translation depends only on the text and the target language, you can reuse it wherever that pair appears.

| Input change | Can the translation stay the same? |
| --- | --- |
| The paragraph moves to another page | Yes. The position matters only when assembling the document. |
| The target language changes | No. Include it in the key. |
| The customer supplies a glossary | Only if the same glossary applies. Include its version if it can change the answer. |

By default an ordinary `Fn` uses its whole input as the key. If you pass the entire document record, two identical paragraphs in different files will have different keys. Instead, pass the text and the target language to the translator. Keep the file name and position in the query so you can put each translation back where it belongs.

Sometimes a handler needs additional information to do its work. For example, it might need a location to fetch a file whose contents you identify by a permanent content ID. You can [choose the fields in the key](../reference/fn.md#keys-decide-which-calls-are-shared) explicitly. The engine can use either location, so both must give the handler the same content and be usable wherever it runs.

## Sharing lasts longer than a row

Imagine two documents arrive while the translator is still working on a paragraph they have in common. Both documents can wait for the same call. When it finishes, each gets a copy of the translation in the right place.

If someone deletes both documents, the translated paragraphs disappear from the current result. A translation that hasn't started yet won't run, so you don't pay for an answer nobody needs. One that's already running will finish. The pipeline still has a record of the call. A third document that arrives next week can reuse the translation as long as you keep [that pipeline's history](../reference/engines.md#storage-and-recovery).

That also applies to a recorded failure. Repeating the query doesn't give a failed call another attempt. Set the [retry policy](../reference/fn.md#implementation-options) according to how the service fails.

## Sharing and batching solve different problems

Suppose a document has ten paragraphs and the same disclaimer appears three times. If the other seven paragraphs are all different, you need eight translations. **Sharing** saves you from translating the disclaimer twice more.

If the provider accepts four paragraphs per request, **batching** lets you send those eight distinct paragraphs in as few as two requests. You still need eight answers, and the provider may charge for all eight. When measuring the savings, check whether your provider bills for requests, inputs or tokens.

See [Share work and retry failures](../functions.md) for a runnable example. Before changing a model, check [when to ask again](../models.md#decide-when-to-ask-again).
