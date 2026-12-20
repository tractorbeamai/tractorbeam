# Time and changing data

The order in which updates arrive can differ from the order in which they happened. For example, if you import older documents while people are editing them, the last version you receive might be months out of date.

An inbox keeps every revision you send. Your query decides which revision represents the current document.

## Let the source define the order

If the source numbers its revisions, use [`latestBy`](../reference/query.md#latestby) to select the highest revision for each ID. A late edit still belongs in the history, but it won't replace a newer one. Use unique revision numbers within each ID. A tie fails the query, even if both revisions are old.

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

A snapshot of a view gives you the rows and a **frontier**, a position in the history of that result. Subscribe from the frontier and Tractorbeam will include changes since the snapshot, including that rename.

Each update you receive is a **frame**: a group of changes and the frontier they take you to. A rename's removal and insertion arrive together. Apply both before showing the new list so readers never see the document disappear between titles. If you save the list, save the new frontier with it so you know where to resume.

A document can change several times between frames. If someone renames it and then restores the original title, the net change can be empty. For an audit log that needs every edit, read the original events instead.

Try [following a changing result](../changes.md) or see [subscribe](../reference/pipeline.md#subscribe) for how to resume.
