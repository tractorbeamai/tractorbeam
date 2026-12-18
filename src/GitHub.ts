import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import { Connection, eq, Fn, Query, Inbox, View } from "tractorbeam-effect-draft";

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
>()("tractorbeam-effect-draft/GitHub/Client") {}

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
  // of the same issue needs a new read. TODO: Pin successful reads across replay.
  const Fetch = Fn.make(`${connection.id}/FetchIssue`, {
    input: Refresh,
    output: Issue,
    error: ReadError,
    memo: true,
    retry: { maxAttempts: 3, when: ["RateLimited"] },
    run: ({ nodeId }) => Effect.flatMap(connection, (client) => client.getIssue(nodeId)),
  });

  // Elect before filtering: a deletion must displace the previous live row.
  // TODO: Reconcile missed or late notifications with a paginated snapshot.
  // A failed read alone cannot distinguish deletion from revoked access.
  const Issues = View.make(`${connection.id}/Issues`, {
    query: Query.from(Events)
      .where((e) => eq(e.event, "issues"))
      .extend((e) => ({ change: Decode.call(e) }))
      .latestBy(
        (e) => e.change.nodeId,
        (e) => e.offset,
      )
      .where((e) => eq(e.change.deleted, false))
      .extend((e) => ({ issue: Fetch.call(e.change.refresh) }))
      .select((e) => ({ id: e.change.nodeId, title: e.issue.title, state: e.issue.state })),
  });

  return {
    Issues,
    members: { inboxes: [Events], functions: [Decode, Fetch], views: [Issues] } as const,
    Live: Layer.mergeAll(Events.Live, Decode.Live, Fetch.Live),
  };
}
