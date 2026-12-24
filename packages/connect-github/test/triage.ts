import { eq, Outbox, Pipeline, Query } from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";

import * as GitHub from "../src/GitHub.ts";

export const Work = GitHub.make("Work");
export const github = GitHub.issues(Work);

const Backlog = Outbox.make("Backlog", {
  query: Query.from(github.Issues)
    .where((i) => eq(i.state, "open"))
    .select((i) => ({ id: i.id, title: i.title })),
  to: (batch) => Effect.log(batch),
});

export const Triage = Pipeline.make("Triage", { ...github.members, outboxes: [Backlog] });
