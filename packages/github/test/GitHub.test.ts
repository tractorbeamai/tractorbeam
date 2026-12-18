import { expect, it } from "@effect/vitest";
import { Scheduler } from "@tractorbeam/sdk/scheduling";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { Handlers, Triage, Work } from "../../../examples/Triage.ts";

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
    const events = yield* Triage.inboxes[0];
    const decode = yield* Triage.functions[0];
    const fetch = yield* Triage.functions[1];
    const batches = yield* Stream.runCollect(events);
    const deliveries = batches.flatMap((batch) => batch.map(([row]) => row));
    expect(deliveries.map((d) => d.id)).toEqual(["ignore", "first", "edit", "delete"]);

    const rows = yield* Scheduler.execute(
      decode,
      deliveries.filter((d) => d.event === "issues"),
    );

    expect(reads).toEqual([]);

    expect(rows.map((row) => [row.refresh.deliveryId, row.deleted])).toEqual([
      ["first", false],
      ["edit", false],
      ["delete", true],
    ]);

    const issues = yield* Scheduler.execute(fetch, [rows[1]!.refresh]);
    expect(reads).toEqual(["I_7"]);
    expect(issues).toEqual([{ title: "Edited", state: "open" }]);
  }).pipe(
    Effect.provide(Handlers),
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
          return { title: "Edited", state: "open" as const };
        }),
    }),
  );
});
