import { SqliteClient } from "@effect/sql-sqlite-node";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";

import { layer } from "../src/internal/storage/storage.ts";

export const Sql = SqliteClient.layer({ filename: ":memory:" });
export const Storage = layer.pipe(Layer.provide(Sql));

export const table = <const N extends string, F extends Schema.Struct.Fields>(
  id: N,
  schema: Schema.Struct<F>,
  key = ["id"],
) => ({ kind: "table" as const, id, schema, key });
