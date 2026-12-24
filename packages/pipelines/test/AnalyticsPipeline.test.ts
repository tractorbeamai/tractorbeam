import { expect, it } from "@effect/vitest";
import { LocalPipelineEngine, Pipeline, Query, View } from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Deliveries } from "../../../examples/analytics/src/Analytics.ts";
import { Sql } from "./sqlite.ts";

it.effect(
  "the engine preserves raw deliveries and validates every read against the requested schema",
  () => {
    const query = Query.from(Deliveries).select((d) => ({ body: d.body, offset: d.offset }));

    const Bytes = View.make("Bytes", { query });

    const pipeline = Pipeline.make("Raw", {
      inboxes: [Deliveries],
      functions: [],
      outboxes: [],
      views: [Bytes],
    });

    const delivery = {
      id: "e1",
      endpoint: "traces",
      event: "trace",
      offset: 3n,
      body: new Uint8Array([0, 255]),
    };

    return Effect.gen(function* () {
      const service = yield* pipeline;
      const before = yield* service.snapshot(Bytes);

      yield* service.evaluate(Deliveries.insert([delivery]));

      yield* service.evaluate(
        Deliveries.insert([
          { ...delivery, offset: 4n, body: new Uint8Array([1]) },
          { ...delivery, offset: 5n, endpoint: "logs" },
          { ...delivery, offset: 6n, id: "e2" },
        ]),
      );

      const snapshot = yield* service.snapshot(Bytes);

      expect(snapshot.rows).toEqual(
        [3n, 5n, 6n].map((offset) => ({ body: delivery.body, offset })),
      );

      const incompatible = {
        ...query,
        schema: Schema.Struct({ body: Schema.String, offset: Schema.BigInt }),
      };

      const malformed = yield* Effect.flip(
        service.evaluate({ ...query, schema: Schema.Struct({ body: Schema.Finite }) }),
      );

      expect(malformed._tag).toBe("SchemaError");
      const WrongSchema = View.make("Bytes", { query: incompatible });
      const mismatch = yield* Effect.flip(service.snapshot(WrongSchema));
      expect(mismatch._tag).toBe("SchemaError");

      const error = yield* service
        .subscribe(WrongSchema, before.cursor)
        .pipe(Stream.take(1), Stream.runDrain, Effect.flip);

      expect(error._tag).toBe("SchemaError");

      const expired = yield* service.subscribe(Bytes, "expired").pipe(Stream.runDrain, Effect.flip);

      expect(expired._tag).toBe("InvalidCursor");
    }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
  },
);
