import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

// Canonical keys for the toy interpreter's data domain. Tag containers too so a
// user's JSON can never impersonate a byte array or an integer.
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
const stringify = Schema.encodeResult(json);
const parse = Schema.decodeResult(json);
export const encode = (value: unknown) => Result.getOrThrow(stringify(pack(value)));

function unpack(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return value;
  }

  const [tag, data] = value;

  switch (tag) {
    case "some":
      return Option.some(unpack(data));
    case "none":
      return Option.none();
    case "success":
      return Result.succeed(unpack(data));
    case "failure":
      return Result.fail(unpack(data));
    case "utc":
      return DateTime.makeUnsafe(data);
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
      throw new TypeError("Invalid local value");
  }
}

export const decode = (text: string) => parse(text).pipe(Result.getOrThrow, unpack);
