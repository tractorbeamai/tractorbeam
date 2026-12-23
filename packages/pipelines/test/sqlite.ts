import { SqliteClient } from "@effect/sql-sqlite-node";
import * as Layer from "effect/Layer";

import * as SqlDatabase from "../src/internal/database/sqlite/database.ts";

export const Sql = SqliteClient.layer({ filename: ":memory:" });
export const Storage = SqlDatabase.layer.pipe(Layer.provide(Sql));
