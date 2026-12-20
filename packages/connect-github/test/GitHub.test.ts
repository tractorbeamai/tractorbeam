import { expect, it } from "@effect/vitest";
import { Worker } from "@tractorbeam/sdk";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Stream from "effect/Stream";

import { Handlers, Triage, Work } from "../../../examples/github-triage/Triage.ts";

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
    const client = yield* RpcTest.makeClient(Worker.from(Triage).rpcs);

    const assignment = <A>(input: A) =>
      ({
        physicalCallId: SecureRandom.uuidV4Unsafe(),
        attempts: [{ logicalCallId: SecureRandom.uuidV4Unsafe(), attempt: 1 }],
        inputs: [input],
      }) as const;

    const deliveries = yield* Stream.runCollect(events);
    expect(deliveries.map((d) => d.id)).toEqual(["ignore", "first", "edit", "delete"]);

    const rows = yield* Effect.forEach(
      deliveries.filter((d) => d.event === "issues"),
      (d) =>
        client["Work/DecodeIssue"](assignment(d)).pipe(
          Effect.flatMap(([row]) =>
            row?._tag === "Suspended"
              ? Effect.die("DecodeIssue must complete in one pass")
              : Effect.fromResult(row!),
          ),
        ),
      { concurrency: 1 },
    );

    expect(reads).toEqual([]);

    expect(rows.map((row) => [row.refresh.deliveryId, row.deleted])).toEqual([
      ["first", false],
      ["edit", false],
      ["delete", true],
    ]);

    const issues = yield* client["Work/FetchIssue"](assignment(rows[1]!.refresh));

    expect(reads).toEqual(["I_7"]);
    expect(issues).toEqual([Result.succeed({ title: "Edited", state: "open" })]);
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
