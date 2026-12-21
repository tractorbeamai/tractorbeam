import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";

import { calledFunctions, inputs } from "./evaluate.ts";
import type { Fields, Query } from "./query.ts";
import { Build, type Policy, type Tables } from "./resourcePolicy.ts";
import { named } from "./service.ts";

export type Evaluation =
  | { readonly status: "ready"; readonly scores?: readonly number[] }
  | { readonly status: "waiting"; readonly recheckAt?: number }
  | { readonly status: "impossible" };

const Decision = Schema.Struct({
  fits: Schema.optionalKey(Schema.Boolean),
  eligible: Schema.optionalKey(Schema.Boolean),
  readyAt: Schema.optionalKey(Schema.Finite),
  score: Schema.optionalKey(Schema.Finite),
});

export type Decision = typeof Decision.Type;
export const isDecision = Schema.is(Decision);

type Plan = { readonly query: Query<Fields>; readonly shared: boolean };
export type Demand = {
  readonly rows: readonly unknown[];
  readonly plans: readonly Plan[];
};

export type Requirement<I, Id = string> = {
  readonly key: string;
  readonly schema: Schema.Schema<unknown>;
  readonly fields: Readonly<Record<string, string>>;
  readonly tables: Tables;
  readonly prepare: Effect.Effect<
    (inputs: readonly unknown[]) => Effect.Effect<Demand, Schema.SchemaError>,
    never,
    Id
  >;
  readonly accepts?: (input: I) => void;
};

export function make<N extends string, F extends Fields = {}>(
  name: N,
  options?: { readonly demand: Schema.Struct<F> },
) {
  type D = Schema.Struct<F>["Type"];
  type Id = `Resource/${N}`;
  const service = named<{ tables: Tables; plans: readonly Plan[] }>()("Resource", name);
  const key = service.key;
  const schema = options?.demand ?? Schema.Struct({} as F);
  const fields = Rec.map(schema.fields, (_, key) => key);

  const tables = {
    active: { id: `${key}/active` },
    admitted: { id: `${key}/admitted` },
    pending: { id: `${key}/pending` },
    candidate: { id: `${key}/candidate` },
    clock: { id: `${key}/clock` },
  };

  const decode = schema.pipe(Schema.toType, Schema.Array, Schema.decodeUnknownEffect);

  function requirement<I>(fields: Readonly<Record<string, string>>): Requirement<I, Id> {
    return {
      key,
      schema: Schema.toType(schema).annotate({ parseOptions: { onExcessProperty: "error" } }),
      fields,
      tables,
      prepare: Effect.gen(function* () {
        const binding = yield* service;

        if (binding.tables !== tables) {
          return yield* Effect.die(`Conflicting resource declarations: ${key}`);
        }

        return (inputs: readonly unknown[]) => {
          const rows = inputs.map((input) =>
            Rec.map(fields, (field) =>
              Predicate.hasProperty(input, field) ? input[field] : undefined,
            ),
          );

          return Effect.map(decode(rows), (rows) => ({ rows, plans: binding.plans }));
        };
      }),
    };
  }

  function layer(...policies: readonly Policy<F>[]) {
    const plans = policies
      .flatMap((p) => p[Build](schema.fields, tables))
      .map((query) => {
        const sources = inputs(query);
        const columns = Object.keys(query.schema.fields);

        if (!columns.length || columns.some((c) => !Object.hasOwn(Decision.fields, c))) {
          throw new Error(`Invalid decision columns for ${name}: ${columns.join(", ")}`);
        }

        if (
          calledFunctions(query).length ||
          !sources.isSubsetOf(new Set(Object.values(tables).map((t) => t.id)))
        ) {
          throw new Error(`Policies for ${name} can only read this resource's relations`);
        }

        return {
          query,
          shared: !sources.has(tables.candidate.id) && !sources.has(tables.clock.id),
        };
      });

    return Layer.succeed(service, { tables, plans });
  }

  return {
    demand: schema,
    layer,
    ...requirement<keyof D extends never ? unknown : D>(fields),
    require: <const M extends { [K in keyof D]: string }>(mapping: M) =>
      requirement<{ [K in keyof D as M[K]]: D[K] }>(mapping),
  };
}

// A time bound is a necessary condition, not permission. Recheck all constraints
// at the latest bound or on a new queue revision, whichever happens first.
export function combine(decisions: Iterable<Decision>, now: number): Evaluation {
  let eligible = true;
  let deadline = now;
  const scores: number[] = [];

  for (const { fits, eligible: allowed, readyAt, score } of decisions) {
    if (fits === false) {
      return { status: "impossible" };
    }

    if (allowed === false) {
      eligible = false;
    }

    if (readyAt !== undefined) {
      deadline = Math.max(deadline, readyAt);
    }

    if (score !== undefined) {
      scores.push(score);
    }
  }

  if (deadline > now) {
    return { status: "waiting", recheckAt: deadline };
  }

  return eligible ? { status: "ready", scores } : { status: "waiting" };
}
