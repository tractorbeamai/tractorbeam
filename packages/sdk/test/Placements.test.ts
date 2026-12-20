import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const decode = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

for (const placement of ["Local", "Customer", "Managed"]) {
  it.live(
    `${placement}: replay is idempotent and a new trace reuses the classification`,
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

        const child = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [`test/e2e/${placement}.ts`], {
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

        const rows = [
          { traceId: "a", category: "timeout", severity: 3 },
          { traceId: "b", category: "other", severity: 1 },
          { traceId: "c", category: "timeout", severity: 3 },
        ];

        // Initial classifications can arrive together or in separate commits.
        const deliveries = yield* Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              deliveryId: Schema.String,
              changes: Schema.NonEmptyArray(Schema.Unknown),
            }),
          ),
        )(events.slice(0, -1));

        expect(new Set(deliveries.map((d) => d.deliveryId)).size).toBe(deliveries.length);

        const changes = deliveries.flatMap((d) => d.changes);
        expect(changes).toHaveLength(3);

        expect(changes).toEqual(
          expect.arrayContaining(rows.map((row) => ({ _tag: "Insert", row }))),
        );

        expect(events.at(-1)).toEqual({
          rows: expect.arrayContaining(rows),
          embeddings: expect.arrayContaining([
            { traceId: "a", vector: [17] },
            { traceId: "c", vector: [17] },
          ]),
          attempts: [{ attempt: 1 }, { attempt: 1 }],
        });

        expect(events.at(-1)).toMatchObject({ rows: { length: 3 }, embeddings: { length: 2 } });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A cold run starts both the host and its worker in separate Node processes.
    60_000,
  );
}
