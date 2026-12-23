import { isDeepStrictEqual } from "node:util";

import { expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { encode } from "../src/internal/query/value.ts";

// Engines key memo entries, distinct rows, groups and Z-set weights by `encode`.
// Equal encodings must mean strictly equal values, so decoding must restore them.
const parse = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown));

function unpack(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return value;
  }

  const [tag, data] = value;

  switch (tag) {
    case "i":
      return BigInt(data);
    case "b":
      return new Uint8Array(data);
    case "a":
      return data.map(unpack);
    case "o":
      return Object.fromEntries(data.map(([key, v]: [string, unknown]) => [key, unpack(v)]));
    case "u":
      return undefined;
    default:
      throw new TypeError(`Unexpected tag: ${tag}`);
  }
}

const decode = (text: string) => parse(text).pipe(Result.getOrThrow, unpack);
type Local =
  | null
  | undefined
  | boolean
  | number
  | string
  | bigint
  | Uint8Array
  | readonly Local[]
  | { readonly [key: string]: Local };

// The tag strings make arrays that look like the codec's own containers likely.
const Local: Schema.Codec<Local> = Schema.Union([
  Schema.Null,
  Schema.Undefined,
  Schema.Boolean,
  Schema.Finite,
  Schema.String,
  Schema.Literals(["i", "b", "a", "o", "u"]),
  Schema.BigInt,
  Schema.Uint8Array,
  Schema.Array(Schema.suspend(() => Local)),
  Schema.Record(
    Schema.String,
    Schema.suspend(() => Local),
  ),
]);

// Arbitrary builds records without a prototype; pipelines decode plain objects.
// Rebuilding them keeps generated `__proto__` keys as own properties. Negative
// zero becomes zero, which shares its encoding just as `-0 === 0`.
const plain = (value: Local, reverse = false): Local => {
  if (Array.isArray(value)) {
    return value.map((item) => plain(item, reverse));
  }

  if (Object.is(value, -0)) {
    return 0;
  }

  if (value === null || typeof value !== "object" || value instanceof Uint8Array) {
    return value;
  }

  const keys = Object.keys(value);

  return Object.fromEntries(
    (reverse ? keys.reverse() : keys).map((key) => [key, plain(Reflect.get(value, key), reverse)]),
  );
};

const local = Arbitrary.schema(Local).pipe(Arbitrary.map((value) => plain(value)));

// Vitest's strict equality reads `constructor`, which a generated key can shadow.
it.prop("decoding an encoded value restores it exactly", [local], ([value]) =>
  isDeepStrictEqual(decode(encode(value)), value),
);

it.prop(
  "object key insertion order never changes an encoding",
  [local],
  ([value]) => encode(plain(value, true)) === encode(value),
);

it.prop(
  "non-finite numbers are rejected wherever they appear",
  [
    local,
    Arbitrary.schema(Schema.Literals([0, 1, 2])).pipe(
      Arbitrary.map((i) => [Number.NaN, Infinity, -Infinity][i]),
    ),
  ],
  ([value, invalid]) => {
    for (const nested of [invalid, [value, invalid], { value, invalid }]) {
      expect(() => encode(nested)).toThrow(TypeError);
    }
  },
);

class Point extends Schema.Class<Point, { readonly brand: unique symbol }>("Point")({
  x: Schema.Finite,
  y: Schema.Finite,
}) {}
class Other extends Schema.Class<Other, { readonly brand: unique symbol }>("Other")({
  x: Schema.Finite,
  y: Schema.Finite,
}) {}
class Missing extends Schema.TaggedError<Missing>()("Missing", { id: Schema.Int }) {}

const date = (ms: number) => DateTime.toDateUtc(DateTime.makeUnsafe(ms));

it("a schema class or date is equal to another with the same declared value", () => {
  const point = Point.make({ x: 1, y: 2 });
  expect(encode(Point.make({ y: 2, x: 1 }))).toBe(encode(point));
  expect(encode(Point.make({ x: 2, y: 1 }))).not.toBe(encode(point));
  expect(encode(Other.make({ x: 1, y: 2 }))).not.toBe(encode(point));
  expect(encode({ x: 1, y: 2 })).not.toBe(encode(point));

  // Two errors differ in where they were made, which isn't part of the value.
  const errors = [Missing.make({ id: 1 }), Missing.make({ id: 1 })].map(encode);
  expect(errors[0]).toBe(errors[1]);
  expect(encode(Missing.make({ id: 2 }))).not.toBe(errors[0]);

  expect(encode(date(5))).toBe(encode(date(5)));
  expect(encode(date(5))).not.toBe(encode(5));
});

it("a class that isn't a schema has no declared value to compare", () => {
  expect(() => encode(new Map())).toThrow(/Unsupported local value/);
});
