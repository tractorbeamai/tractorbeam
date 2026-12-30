import { readFileSync, writeFileSync } from "node:fs";

import type * as EffectVitest from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { track } from "./sometimes.ts";

type Vitest = typeof EffectVitest;
type Prop = Vitest["it"]["prop"];
type Arbitraries = EffectVitest.Vitest.Arbitraries;
// A test's body may fail with any error, which fails or falsifies its test.
type Body = (
  values: unknown,
  ctx: unknown,
) => boolean | void | Effect.Effect<boolean | void, unknown, Scope.Scope>;
type Options = number | { readonly timeout?: number } | undefined;

const fuzzing = process.env["FUZZ"] === "1";
const runs = Number(process.env["FUZZ_RUNS"] ?? 1000);
const seconds = Number(process.env["FUZZ_SECONDS"] ?? Infinity);
export const seed =
  process.env["FUZZ_SEED"] || String(crypto.getRandomValues(new Uint32Array(1))[0]);
export const maxSize = 30;

/**
 * `@effect/vitest` with `it.prop` and `it.effect.prop` replaced by versions
 * that replay recorded failures and, under `FUZZ=1`, record new ones.
 *
 * In `*Simulation.test.ts`, every property checks the same nonempty list of
 * inputs from the adjacent `.cases.json`. The corpus must reach every
 * `sometimes` state for each scheduling strategy and property on its own.
 * Other properties use `@effect/vitest`'s generator. In either case each
 * recorded failure in `.regressions.json` runs as a separate test.
 * With `FUZZ=1`, each property becomes a `fuzz: <name>` test that checks
 * `FUZZ_RUNS` inputs from `FUZZ_SEED` and records the shrunk input of a failure.
 * Check `FUZZ_SECONDS` between inputs so the current input can finish and
 * shrink even if the property runs out of time.
 */
export function withRegressions(vitest: Vitest): Vitest {
  const prop = (stock: Prop) =>
    ((name: string, arbitraries: Arbitraries, body: Body, options?: Options) => {
      const base = String(vitest.expect.getState().testPath).replace(/\.test\.ts$/u, "");
      const file = `${base}.regressions.json`;
      const checked = track(name, body, !fuzzing);

      if (fuzzing) {
        vitest.it.effect(`fuzz: ${name}`, () => fuzz(file, name, arbitraries, checked));
        return;
      }

      const timeout = typeof options === "number" ? options : options?.timeout;

      if (base.endsWith("Simulation")) {
        const cases = Schema.decodeSync(Cases)(readFileSync(`${base}.cases.json`, "utf8"));

        vitest.it.effect(
          name,
          (ctx) =>
            Effect.forEach(cases, (input) => replay(checked, input, ctx), {
              concurrency: 1,
              discard: true,
            }),
          timeout,
        );
      } else {
        stock(name, arbitraries, checked as never, options as never);
      }

      const replayed = track(name, body, false);

      for (const [index, input] of (read(file)[name] ?? []).entries()) {
        vitest.it.effect(
          `${name} (regression ${index + 1})`,
          (ctx) => replay(replayed, input, ctx),
          timeout,
        );
      }
    }) as Prop;

  const override = <T extends object>(target: T, overrides: Record<string, unknown>) =>
    new Proxy(target, {
      get: (t, key, receiver) =>
        typeof key === "string" && Object.hasOwn(overrides, key)
          ? overrides[key]
          : Reflect.get(t, key, receiver),
    });

  const effect = override(vitest.it.effect, {
    prop: prop(vitest.it.effect.prop as unknown as Prop),
  });

  const it = override(vitest.it, { prop: prop(vitest.it.prop), effect });

  return { ...vitest, it, effect, prop: it.prop };
}

function fuzz(file: string, name: string, arbitraries: Arbitraries, body: Body) {
  return Effect.gen(function* () {
    const inputs = arbitrary(arbitraries);
    const deadline = wallClock() + seconds * 1000;

    for (let index = 0; index < runs && wallClock() < deadline; index++) {
      // A single-run check always uses its maximum size. Cycle through the
      // sizes ourselves so even a short search sees large and small inputs.
      const size = maxSize - (index % (maxSize + 1));

      const result = yield* Arbitrary.checkEffect(
        inputs,
        // A thrown assertion or failed Effect falsifies the input, as in `it.prop`.
        (values) =>
          holds(body, values, undefined).pipe(
            Effect.catchCauseIf((cause) => !Cause.hasInterrupts(cause), Effect.fail),
          ),
        { runs: 1, size, seed: `${seed}:${index}` },
      );

      if (Predicate.isTagged(result, "Falsified")) {
        record(file, name, encode(result.shrunkInput));
      }

      const failure = Arbitrary.formatCheckFailure(result);

      if (failure !== undefined) {
        return yield* Effect.die(new Error(`${failure}\nSeed: ${seed}\nRecorded in ${file}`));
      }
    }
  });
}

// Properties run under `it.effect`'s TestClock and move it forward, so a time
// budget reads the wall clock instead.
function wallClock() {
  return performance.now();
}

// Each argument is a Schema or an Arbitrary, as `it.prop` takes them.
function arbitrary(arbitraries: Arbitraries) {
  const compile = (input: Schema.Schema<unknown> | Arbitrary.Arbitrary<unknown>) =>
    Arbitrary.isArbitrary(input) ? input : Arbitrary.schema(input);

  return Arbitrary.all(
    Array.isArray(arbitraries)
      ? arbitraries.map(compile)
      : Object.fromEntries(
          Object.entries(arbitraries).map(([key, input]) => [key, compile(input)]),
        ),
  ) as Arbitrary.Arbitrary<unknown>;
}

// Like @effect/vitest, close each input's scope before starting the next.
// Otherwise every worker and RPC client stays alive for the entire fuzz run.
function holds(body: Body, values: unknown, ctx: unknown) {
  return Effect.suspend(() => {
    const output = body(values, ctx);
    return Effect.isEffect(output) ? output : Effect.succeed(output);
  }).pipe(
    Effect.scoped,
    Effect.map((output) => output !== false),
  );
}

function replay(body: Body, input: unknown, ctx: unknown) {
  return Effect.flatMap(holds(body, decode(input), ctx), (ok) =>
    ok ? Effect.void : Effect.die(new Error("The property returned false.")),
  );
}

const Cases = Schema.Unknown.pipe(Schema.NonEmptyArray, Schema.fromJsonString);

const Regressions = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Array(Schema.Unknown)),
);

function read(file: string): Record<string, readonly unknown[]> {
  try {
    return Schema.decodeSync(Regressions)(readFileSync(file, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return {};
    }

    throw error;
  }
}

function record(file: string, name: string, input: unknown) {
  const regressions = read(file);
  const cases = regressions[name] ?? [];
  const known = cases.some((recorded) => JSON.stringify(recorded) === JSON.stringify(input));

  if (!known) {
    const updated = { ...regressions, [name]: [...cases, input] };
    writeFileSync(file, `${JSON.stringify(updated, null, 2)}\n`);
  }
}

// JSON with tags for the values it lacks. An object with a `$` key is wrapped
// in `$object` so its keys can't be read as a tag.
function encode(value: unknown): unknown {
  switch (typeof value) {
    case "bigint":
      return { $bigint: String(value) };
    case "undefined":
      return { $undefined: true };
    case "number":
      if (Object.is(value, -0)) {
        return { $number: "-0" };
      }

      return Number.isFinite(value) ? value : { $number: String(value) };
    case "string":
    case "boolean":
      return value;
    default:
  }

  if (value === null) {
    return value;
  }

  if (value instanceof Uint8Array) {
    return { $bytes: [...value] };
  }

  if (Array.isArray(value)) {
    return value.map(encode);
  }

  const prototype = Object.getPrototypeOf(value);

  if (typeof value !== "object" || (prototype !== Object.prototype && prototype !== null)) {
    throw new TypeError(`A regression input must be plain data, not ${String(value)}`);
  }

  const entries = Object.entries(value).map(([key, v]) => [key, encode(v)]);
  const object = Object.fromEntries(entries);
  return entries.some(([key]) => String(key).startsWith("$")) ? { $object: object } : object;
}

function decode(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(decode);
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  const [tag, data] = Object.entries(value).length === 1 ? Object.entries(value)[0]! : [];

  switch (tag) {
    case "$bigint":
      return BigInt(data);
    case "$undefined":
      return undefined;
    case "$number":
      return data === "-0" ? -0 : Number(data);
    case "$bytes":
      return new Uint8Array(data);
    case "$object":
      return Object.fromEntries(Object.entries(data).map(([key, v]) => [key, decode(v)]));
    default:
      return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, decode(v)]));
  }
}
