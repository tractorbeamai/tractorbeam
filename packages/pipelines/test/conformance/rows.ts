import type * as Query from "@tractorbeam/pipelines/Query";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

// Test rows hold JSON values. Engines may return fields in different orders.
const json = Schema.encodeResult(Schema.fromJsonString(Schema.Unknown));

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }

  if (!Predicate.isObject(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map((key) => [key, sortKeys(Reflect.get(value, key))]),
  );
}

export const encode = (value: unknown) => Result.getOrThrow(json(sortKeys(value)));

export const multiset = (rows: readonly unknown[]) => rows.map(encode).toSorted();

export function apply<A>(rows: readonly A[], changes: readonly Query.Change<A>[]) {
  const result = [...rows];

  for (const change of changes) {
    if (Predicate.isTagged(change, "Insert")) {
      result.push(change.row);
    } else {
      const key = encode(change.row);
      const index = result.findIndex((row) => encode(row) === key);

      if (index < 0) {
        throw new Error(`Removed a row that was not present: ${key}`);
      }

      result.splice(index, 1);
    }
  }

  return result;
}
