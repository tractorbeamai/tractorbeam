import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { eq, Pipeline, Query, Outbox } from "tractorbeam-effect-draft";
import * as GitHub from "tractorbeam-effect-draft/GitHub";

export const Work = GitHub.make("Work");
export const github = GitHub.issues(Work);

export const Backlog = Outbox.make("Backlog", {
  query: Query.from(github.Issues)
    .where((i) => eq(i.state, "open"))
    .select((i) => ({ id: i.id, title: i.title }))
    .materialize(),
  to: (batch) => Effect.log(batch),
});

export const Triage = Pipeline.make("Triage", { ...github.members, outboxes: [Backlog] });
export const Handlers = Layer.merge(github.Live, Backlog.Live);
