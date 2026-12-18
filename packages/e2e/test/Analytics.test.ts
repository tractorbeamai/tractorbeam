import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const decode = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

for (const placement of ["Local", "Customer", "Managed"]) {
  it.live(`${placement}: replay is idempotent and a new trace reuses the classification`, () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const child = yield* spawner.spawn(
        ChildProcess.make(process.execPath, [`src/${placement}.ts`], {
          stderr: "inherit",
          forceKillAfter: "2 seconds",
        }),
      );

      const events = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.mapEffect((line) => decode(line)),
        Stream.runCollect,
      );

      const code = yield* child.exitCode;
      expect(code).toBe(0);

      expect(events).toHaveLength(5);

      expect(events.slice(0, 2)).toEqual(
        expect.arrayContaining([
          { message: "Request timed out" },
          { message: "Permission denied" },
        ]),
      );

      const timeout = { reason: "timeout", failures: 1 };
      const updated = { reason: "timeout", failures: 2 };
      const other = { reason: "other", failures: 1 };

      expect(events[2]).toEqual({
        deliveryId: expect.any(String),
        changes: expect.arrayContaining([
          { _tag: "Insert", row: timeout },
          { _tag: "Insert", row: other },
        ]),
      });

      expect(events[3]).toEqual({
        deliveryId: expect.any(String),
        changes: expect.arrayContaining([
          { _tag: "Remove", row: timeout },
          { _tag: "Insert", row: updated },
        ]),
      });

      expect(events[4]).toEqual({ rows: expect.arrayContaining([updated, other]) });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}
