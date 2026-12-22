import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { eq, LocalPipelineEngine, Query } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { github, Triage, Work } from "../../../examples/github-triage/src/Triage.ts";

it.effect("GitHub edits produce distinct refresh inputs and only the function reads GitHub", () => {
  const reads: string[] = [];

  const delivery = (id: string, offset: bigint, action: string) => ({
    id,
    offset,
    endpoint: "work",
    event: "issues",
    body: new TextEncoder().encode(`{"action":"${action}","issue":{"node_id":"I_7"}}`),
  });

  return Effect.gen(function* () {
    const triage = yield* Triage;
    const [Events] = Triage.inboxes;
    const events = yield* Events;
    const deliveries = yield* Stream.runCollect(events);
    expect(deliveries.map((d) => d.id)).toEqual(["ignore", "first", "edit", "delete"]);
    expect(reads).toEqual([]);

    const snapshots = yield* Effect.forEach(
      deliveries,
      (event) =>
        Effect.gen(function* () {
          yield* triage.evaluate(Events.insert([event]), { id: event.id });

          const { rows } = yield* triage.snapshot(github.Issues);
          return rows;
        }),
      { concurrency: 1 },
    );

    expect(snapshots).toEqual([
      [],
      [{ id: "I_7", title: "Opened", state: "open" }],
      [{ id: "I_7", title: "Edited", state: "open" }],
      [],
    ]);

    const calls = yield* triage.evaluate(
      Query.from(Triage.functions[1].logicalCalls)
        .where((c) => eq(c.status._tag, "Succeeded"))
        .select((c) => ({ id: c.input.deliveryId, title: c.status.value.title })),
    );

    expect(calls).toEqual(
      expect.arrayContaining([
        { id: "first", title: "Opened" },
        { id: "edit", title: "Edited" },
      ]),
    );

    expect(reads).toEqual(["I_7", "I_7"]);
  }).pipe(
    Effect.provide(
      Layer.merge(
        Triage.inboxes[0].Live,
        LocalPipelineEngine.layerSql(Triage).pipe(
          Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
    Effect.provideService(Work, {
      deliveries: Stream.make(
        { ...delivery("ignore", 0n, ""), event: "ping", body: new Uint8Array() },
        delivery("first", 1n, "opened"),
        delivery("edit", 2n, "edited"),
        delivery("delete", 3n, "deleted"),
      ),
      getIssue: (nodeId) =>
        Effect.sync(() => {
          reads.push(nodeId);
          return { title: reads.length === 1 ? "Opened" : "Edited", state: "open" as const };
        }),
    }),
  );
});
