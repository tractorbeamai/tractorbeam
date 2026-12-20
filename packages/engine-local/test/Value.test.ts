import { isDeepStrictEqual } from "node:util";

import { expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { encode } from "../src/internal/value.ts";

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
