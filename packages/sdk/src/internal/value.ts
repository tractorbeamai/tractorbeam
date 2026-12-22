import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export type Fields = Record<string, Schema.Schema<unknown>>;
export type Children<S> = S extends { readonly fields: infer F extends Fields }
  ? F
  : S extends { readonly tag: "_tag"; readonly cases: infer Cases }
    ? { readonly _tag: Schema.Schema<keyof Cases & string> }
    : never;

export function mapField(
  schema: Schema.Schema<unknown>,
  make: (schema: Schema.Schema<unknown>, path: string[]) => object,
  path: string[] = [],
): object {
  const ref = make(schema, path);

  if ("fields" in schema) {
    const children = Object.entries(schema.fields as Fields).map(([key, child]) => [
      key,
      mapField(child, make, [...path, key]),
    ]);

    Object.assign(ref, Object.fromEntries(children));
  } else if ("cases" in schema && "tag" in schema && schema.tag === "_tag") {
    const tag = Schema.Literals(Object.keys(schema.cases as Fields));
    Object.assign(ref, { _tag: make(tag, [...path, "_tag"]) });
  }

  return ref;
}

export function project(input: unknown, fields: readonly string[]) {
  return fields.map((field) => Reflect.get(input as object, field));
}

export function readPath(input: unknown, path: readonly string[]) {
  return path.reduce<unknown>((value, field) => Reflect.get(value as object, field), input);
}

export function hasPath(input: unknown, path: readonly string[]) {
  const field = path.at(-1);
  return field === undefined || Reflect.has(readPath(input, path.slice(0, -1)) as object, field);
}

// Canonical equality keys for the interpreter's data domain: memo keys,
// distinct rows, groups and diffs. Storage encodes rows with each table's
// schema instead. Tag containers too so a user's JSON can never impersonate a
// byte array or an integer.
function pack(value: unknown): unknown {
  if (typeof value === "bigint") {
    return ["i", String(value)];
  }

  if (value instanceof Uint8Array) {
    return ["b", Array.from(value)];
  }

  if (Array.isArray(value)) {
    return ["a", value.map(pack)];
  }

  if (value === undefined) {
    return ["u"];
  }

  if (Option.isOption(value)) {
    return Option.isSome(value) ? ["some", pack(value.value)] : ["none"];
  }

  if (Result.isResult(value)) {
    return Result.isSuccess(value)
      ? ["success", pack(value.success)]
      : ["failure", pack(value.failure)];
  }

  if (DateTime.isDateTime(value) && DateTime.isUtc(value)) {
    return ["utc", DateTime.toEpochMillis(value)];
  }

  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }

  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError("Unsupported local value");
  }

  return [
    "o",
    Object.keys(value)
      .sort()
      .map((k) => [k, pack(Reflect.get(value, k))]),
  ];
}

const json = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeResult(json);
const decodeJson = Schema.decodeResult(json);
export const stringify = (value: unknown) => Result.getOrThrow(encodeJson(value));
export const parse = (text: string) => Result.getOrThrow(decodeJson(text));
export const encode = (value: unknown) => stringify(pack(value));
