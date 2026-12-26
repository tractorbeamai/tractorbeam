import { Connection, desc, eq, Fn, Query, Inbox, View } from "@tractorbeam/pipelines";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

const Issue = Schema.Struct({ title: Schema.String, state: Schema.Literals(["open", "closed"]) });

const ReadError = Schema.Union([
  Schema.TaggedStruct("RateLimited", {}),
  Schema.TaggedStruct("Unavailable", {}),
]);

export class Client extends Context.Service<
  Client,
  {
    deliveries: Stream.Stream<Inbox.Delivery>;
    getIssue: (nodeId: string) => Effect.Effect<typeof Issue.Type, typeof ReadError.Type>;
  }
>()("@tractorbeam/connect-github/GitHub/Client") {}

export function make<N extends string>(name: N) {
  return Connection.make(name, Client);
}

const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      action: Schema.String,
      issue: Schema.Struct({ node_id: Schema.String }),
    }),
  ),
);

const Refresh = Schema.Struct({
  nodeId: Schema.String,
  endpoint: Schema.String,
  deliveryId: Schema.String,
});

export function issues<N extends string>(connection: ReturnType<typeof make<N>>) {
  const Events = Inbox.webhook(`${connection.id}/Webhooks`, connection);

  const Decode = Fn.make(`${connection.id}/DecodeIssue`, {
    input: Inbox.Delivery,
    output: Schema.Struct({
      nodeId: Schema.String,
      deleted: Schema.Boolean,
      refresh: Refresh,
    }),
    error: Schema.TaggedStruct("InvalidIssue", { deliveryId: Schema.String }),
    run: ({ id, endpoint, body }) =>
      Effect.gen(function* () {
        const { action, issue } = yield* decode(new TextDecoder().decode(body));
        const nodeId = issue.node_id;
        const refresh = { nodeId, endpoint, deliveryId: id };
        return { nodeId, deleted: action === "deleted", refresh };
      }).pipe(Effect.mapError(() => ({ _tag: "InvalidIssue" as const, deliveryId: id }))),
  });

  // A read observes GitHub at fetch time. Scope reuse to this delivery: an edit
  // of the same issue needs a new read.
  const Fetch = Fn.make(`${connection.id}/FetchIssue`, {
    input: Refresh,
    output: Issue,
    error: ReadError,
    retry: { maxAttempts: 3 },
    run: ({ nodeId }) => Effect.flatMap(connection, (client) => client.getIssue(nodeId)),
  });

  const changes = Query.from(Events)
    .where((e) => eq(e.event, "issues"))
    .select((e) => ({ offset: e.offset, change: Decode.call(e) }));

  // Elect before filtering: a deletion must displace the previous live row.
  // TODO: Reconcile missed or late notifications with a paginated snapshot.
  // A failed read alone cannot distinguish deletion from revoked access.
  const current = Query.from(changes)
    .distinctOn(
      (e) => e.change.nodeId,
      (e) => [desc(e.offset)],
    )
    .where((e) => eq(e.change.deleted, false))
    .select((e) => ({ id: e.change.nodeId, issue: Fetch.call(e.change.refresh) }));

  const Issues = View.make(`${connection.id}/Issues`, {
    query: Query.from(current).select((e) => ({
      id: e.id,
      title: e.issue.title,
      state: e.issue.state,
    })),
  });

  return {
    Issues,
    members: { inboxes: [Events], functions: [Decode, Fetch], views: [Issues] } as const,
    Live: Layer.mergeAll(Events.Live, Decode.Live, Fetch.Live),
  };
}
