import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";

import { named } from "../engine.ts";
import { Execution, type Measurement, physicalCallId } from "../execution/attempt.ts";
import { calledFunctions, type Fields, inputs, type Query } from "../query/query.ts";
import { Build, type Policy, policyTables, type Tables } from "./policy.ts";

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
const isDecision = Schema.is(Decision);

export type Demand = {
  readonly row: unknown;
  readonly plans: readonly Query<Fields>[];
};

// What a policy reads besides the charges on record and the calls that hold a slot.
export type Observation = {
  // Demands, one for each logical input.
  readonly pending: readonly unknown[];
  readonly candidate: readonly unknown[];
  readonly now: number;
};

export function decision(rows: readonly unknown[]): Decision {
  const [row] = rows;

  if (rows.length !== 1 || !isDecision(row)) {
    throw new Error("A resource policy must return exactly one valid decision");
  }

  return row;
}

export type Consumption = Measurement & {
  readonly physicalCallId: string;
};
export const ConsumptionObservers = Context.Reference<readonly ((entry: Consumption) => void)[]>(
  "@tractorbeam/pipelines/ConsumptionObservers",
  { defaultValue: () => [] },
);

function consumptionTable<S extends Schema.Top>(name: string, amount: S) {
  return {
    kind: "table" as const,
    id: `@tractorbeam/pipelines/Resource/${name}/consumption`,
    schema: Schema.Struct({
      physicalCallId,
      functionId: Schema.String,
      sequence: Schema.Int,
      amount,
    }),
  };
}

export type Requirement<
  I,
  Id = string,
  Amount extends Schema.Struct<Fields> = Schema.Struct<Fields>,
> = {
  readonly name: string;
  readonly consumption: ReturnType<typeof consumptionTable<Amount>>;
  readonly project: (input: unknown) => Effect.Effect<unknown, Schema.SchemaError>;
  readonly key: string;
  readonly schema: Schema.Schema<unknown>;
  readonly fields: Readonly<Record<string, string>>;
  readonly tables: Tables;
  readonly prepare: Effect.Effect<
    (input: unknown) => Effect.Effect<Demand, Schema.SchemaError>,
    never,
    Id
  >;
  readonly accepts?: (input: I) => void;
};

export function make<N extends string, F extends Fields = {}, C extends Fields = F>(
  name: N,
  options?: { readonly demand?: Schema.Struct<F>; readonly consumption?: Schema.Struct<C> },
) {
  type D = Schema.Struct<F>["Type"];
  type Id = `Resource/${N}`;
  const service = named<{ tables: Tables; plans: readonly Query<Fields>[] }>()("Resource", name);
  const key = service.key;
  const schema = options?.demand ?? Schema.Struct({} as F);
  const fields = Rec.map(schema.fields, (_, key) => key);
  const tables = policyTables(key, schema);
  const ids = new Set<string>(Object.values(tables).map((table) => table.id));
  const demand = Schema.toType(schema);
  const stored = demand.annotate({ parseOptions: { onExcessProperty: "error" } });
  const decode = Schema.decodeUnknownEffect(demand);

  const amountSchema: Schema.Struct<NoInfer<C>> =
    options?.consumption ?? (schema as unknown as Schema.Struct<C>);

  const consumption = consumptionTable(name, amountSchema);
  const validate = Schema.decodeUnknownEffect(Schema.toType(amountSchema));

  const consume = Effect.fnUntraced(function* (amount: typeof amountSchema.Type) {
    const { physicalCallId } = yield* Execution;
    const validated = yield* validate(amount).pipe(Effect.orDie);

    for (const observe of yield* ConsumptionObservers) {
      observe({ physicalCallId, resource: name, amount: validated });
    }
  });

  function requirement<I>(fields: Readonly<Record<string, string>>): Requirement<
    I,
    Id,
    typeof amountSchema
  > & {
    readonly consume: typeof consume;
  } {
    const columns = Object.entries(fields);

    const project = (input: unknown) =>
      decode(
        Object.fromEntries(
          columns.map(([name, field]) => [
            name,
            Predicate.hasProperty(input, field) ? input[field] : undefined,
          ]),
        ),
      );

    return {
      name,
      consume,
      consumption,
      project,
      key,
      schema: stored,
      fields,
      tables,
      prepare: Effect.gen(function* () {
        const { tables: declared, plans } = yield* service;

        if (declared !== tables) {
          return yield* Effect.die(`Conflicting resource declarations: ${key}`);
        }

        return (input: unknown) => Effect.map(project(input), (row) => ({ row, plans }));
      }),
    };
  }

  function layer(...policies: readonly Policy<F>[]) {
    const plans = policies.flatMap((p) => p[Build](tables));

    for (const query of plans) {
      const sources = inputs(query);
      const columns = Object.keys(query.schema.fields);

      if (!columns.length || columns.some((c) => !Object.hasOwn(Decision.fields, c))) {
        throw new Error(`Invalid decision columns for ${name}: ${columns.join(", ")}`);
      }

      if (calledFunctions(query).length || !sources.isSubsetOf(ids)) {
        throw new Error(`Policies for ${name} can only read this resource's tables`);
      }
    }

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
