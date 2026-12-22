# Keep a search index up to date

Keep a search index in sync with a collection of documents by writing a query for the documents that should be searchable. As you send edits and deletions, Tractorbeam delivers only the changes to your indexing code.

Suppose you change your returns policy. The guide now says “Paid returns,” but an earlier edit that says “Free returns” arrives a few seconds later. Customers searching for `free` shouldn't find an offer you've withdrawn.

Your query decides which revision customers should see. If you wanted to read the current documents inside Tractorbeam, you could use a [view](concepts/when-queries-run.md). Here you want to update a separate index, so you'll attach an [outbox](reference/outbox.md) to the query.

> **Revisions** → **Current documents** → **Outbox** → **Search index**

Tractorbeam works out which rows changed. You provide the code that writes those changes to the index.

The [example](../examples/search/src/Search.ts) uses SQLite full-text search so you can try it without running a search service.

## Search after each edit

After `pnpm install`, run this from the repository root with Node.js 26.15.1:

```sh
pnpm --filter @tractorbeam/example-search dev
```

The program inserts one revision at a time. An insert finishes once its changes are in the outbox, which can be a moment before the index has them. So before each search, the program [waits for the deliveries to succeed](reference/outbox.md#wait-for-the-destination).

| Revision received                                  | Search for `free` | Search for `paid` |
| -------------------------------------------------- | ----------------- | ----------------- |
| `guide:1` says “Free returns”                      | guide             | No matches        |
| `faq:1` says the same thing                        | faq, guide        | No matches        |
| `guide:3` says “Paid returns”                      | faq               | guide             |
| `guide:2` arrives late with “Free returns by mail” | faq               | guide             |
| `faq:2` deletes the FAQ                            | No matches        | guide             |

Notice that `guide:2` arrives after `guide:3` but changes neither search result. And even after the guide changes, the FAQ still matches `free` until you delete it. The query needs to distinguish both revisions of the same page and different pages with the same text.

## Choose the version customers should see

Give each document a stable ID and each edit a higher revision. Send a deletion as a new revision with `deleted: true`. Use the ID and revision together as the inbox key so the sender can retry the same edit without dropping later ones.

```ts
const current = Query.from(Documents)
  .latestBy(
    (d) => d.id,
    (d) => d.revision,
  )
  .where((d) => eq(d.deleted, false))
  .select((d) => ({ id: d.id, text: d.text }));
```

`latestBy` picks revision 3 for the guide and revision 2 for the FAQ. Only then does `where` discard the deleted FAQ. If you reversed those steps, you'd discard the deletion first, leaving revision 1 as the latest FAQ. The offer would reappear in search.

We keep `id` in the result because the index needs to know which page to update. We can leave out `revision`: if a new revision has exactly the same ID and text, there's nothing for the index to change.

## Write changes to the index

When the guide changes, the outbox delivers a removal for “Free returns” and an insertion for “Paid returns.” Both changes refer to `guide`, and either one can come first. If you applied the insertion first and then deleted by ID, you'd delete the new guide too.

The handler uses two passes over the delivery. First it clears the affected IDs. Then it inserts just the rows that belong in the index:

```ts
const remove = db.prepare("DELETE FROM pages WHERE id = ?");
const insert = db.prepare("INSERT INTO pages VALUES (?, ?)");

const Index = Outbox.make("Index", {
  query: current,
  to: ({ changes }) =>
    Effect.sync(() => {
      for (const { row } of changes) {
        remove.run(row.id);
      }

      for (const { _tag, row } of changes) {
        if (_tag === "Insert") {
          insert.run(row.id, row.text);
        }
      }
    }),
});
```

Register `Index` in the pipeline's `outboxes`. When `guide:3` arrives, the handler replaces the guide and leaves the FAQ alone. The late revision changes no result, so the index receives no write.

Try changing `guide:2` to `guide:4` by editing its `revision` field. The search for `free` should now return `guide` even after the FAQ disappears. The search for `paid` should return nothing.

## Retry a write or rebuild the index

The demo starts with an empty pipeline and index in memory on each run. With a persistent index, a crash between the two passes could leave the guide missing. Apply both passes in one transaction and [record the delivery ID](recovery.md#when-a-delivery-goes-unacknowledged) in that transaction so you can recognize a repeated delivery.

If you clear the index but keep the pipeline, Tractorbeam still has a record of successful deliveries. It won't automatically send those changes again. Rebuild the index from the current documents rather than waiting for the next edit to each page.

## Add semantic search

The example uses keyword search and makes no model calls. For semantic search, you might want a vector for every page. Remember when the guide and FAQ both said “Free returns”? You need two search results, but you only need to embed that text once.

Pass the current text to an [embedding function](reference/ai.md#embed-text-for-search). Keep the document ID alongside the vector, outside the function's input. That lets the two pages share the embedding while you can still edit or delete each page independently.
