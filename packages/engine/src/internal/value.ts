import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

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

const stringify = Schema.encodeResult(Schema.fromJsonString(Schema.Unknown));
export const encode = (value: unknown) => Result.getOrThrow(stringify(pack(value)));
