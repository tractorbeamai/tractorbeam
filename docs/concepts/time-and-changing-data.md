# Time and changing data

The order in which updates arrive can differ from the order in which they happened. For example, if you import older documents while people are editing them, the last version you receive might be months out of date.

An inbox keeps every revision you send. Your query decides which revision represents the current document.

## Let the source define the order

If the source numbers its revisions, use [`distinctOn`](../reference/query.md#distincton) to select the highest revision for each ID. A late edit still belongs in the history, but it won't replace a newer one. Use unique revision numbers within each ID. A tie fails the query, even if both revisions are old.

What happens when someone deletes a document? The inbox still contains the earlier revisions. You need a record that tells you they're no longer current, so send the deletion as another revision.

The order of operations matters. If you filter out deletions first, the query can only see the older, visible revisions. It picks the newest of those and the document reappears. Choose the latest revision **before** filtering, and a deletion leaves no document to display.

## How a rename appears in the result

Suppose a document changes its title. A query that returns the current title publishes these changes for that document:

| Before | Event              | Changes                        | After |
| ------ | ------------------ | ------------------------------ | ----- |
| Empty  | Create             | Insert “Draft”                 | Draft |
| Draft  | Rename             | Remove “Draft”, insert “Guide” | Guide |
| Guide  | Older edit arrives | None                           | Guide |
| Guide  | Delete             | Remove “Guide”                 | Empty |

A change applies to one occurrence. If two documents have the same title, deleting one should leave the other. Keep the document ID in the query if a consumer needs to tell them apart.

## Follow a result without missing an update

Suppose you load a list of documents and then start listening for edits. Someone renames a document between those two operations. The list you loaded still has the old title, and if you listen only for future edits you'll never see the rename.

Subscribing to a view closes that gap. You first receive every current row, then the changes since, so there is no moment when an edit can go missing.

Changes arrive in groups. A rename's removal and insertion arrive together. Apply both before showing the new list so readers never see the document disappear between titles. If you lose the connection, subscribe again and replace your list with the first group.

A document can change several times between groups. If someone renames it and then restores the original title, the net change can be empty. For an audit log that needs every edit, read the original events instead.

Try [following a changing result](../changes.md) or see [subscribe](../reference/pipeline.md#subscribe) for the details.
