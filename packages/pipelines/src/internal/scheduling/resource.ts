import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";

import { EngineError, named } from "../engine.ts";
import {
  Execution,
  type Measurement,
  logicalCallId,
  physicalCallId,
  Stored,
} from "../execution/physicalCall.ts";
import {
  calledFunctions,
  column,
  type Expression,
  type Fields,
  inputs,
  type Node,
  operand,
  type Query,
  requireScope,
} from "../query/query.ts";
import { scalar } from "../query/scalar.ts";
import { mapField, readPath } from "../query/value.ts";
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

// What a policy reads besides the charges on record and the physical calls that hold a slot.
export type Observation = {
  readonly queued: readonly unknown[];
  readonly batch: readonly unknown[];
  readonly now: number;
};

export function decision(rows: readonly unknown[]): Decision {
  const [row] = rows;

  if (rows.length !== 1 || !isDecision(row)) {
    throw new Error("A resource policy must return exactly one valid decision");
  }

  return row;
}

export type Usage = Measurement & {
  readonly physicalCallId: string;
};
export const UsageObservers = Context.Reference<readonly ((entry: Usage) => void)[]>(
  "@tractorbeam/pipelines/UsageObservers",
  { defaultValue: () => [] },
);

export function resourcePhysicalCalls<R extends Schema.Top, U extends Schema.Top>(
  name: string,
  request: R,
  amount: U,
) {
  return {
    kind: "table" as const,
    id: `@tractorbeam/pipelines/Resource/${name}/physicalCalls`,
    schema: Schema.Struct({
      physicalCallId,
      functionId: Schema.String,
      startedAt: Schema.DateTimeUtc,
      status: Stored.fields.status,
      attempts: Schema.NonEmptyArray(
        Schema.Struct({ logicalCallId, attempt: Schema.Int, request }),
      ),
      usage: Schema.Array(amount),
    }),
  };
}

export function usageTable<S extends Schema.Top>(name: string, amount: S) {
  return {
    kind: "table" as const,
    id: `@tractorbeam/pipelines/Resource/${name}/usage`,
    schema: Schema.Struct({
      physicalCallId,
      functionId: Schema.String,
      sequence: Schema.Int,
      amount,
    }),
  };
}

type Input<I> = Expression<I, "input"> &
  ([I] extends [Record<string, unknown>] ? { readonly [K in keyof I]-?: Input<I[K]> } : unknown);

export type Requirement<
  I,
  Id = string,
  Amount extends Schema.Struct<Fields> = Schema.Struct<Fields>,
  Request extends Schema.Struct<Fields> = Schema.Struct<Fields>,
> = {
  readonly name: string;
  readonly physicalCalls: ReturnType<typeof resourcePhysicalCalls<Request, Amount>>;
  readonly usage: ReturnType<typeof usageTable<Amount>>;
  readonly usageSchema: Amount | undefined;
  recordUsage(amount: Amount["Type"]): Effect.Effect<void, never, Execution>;
  readonly project: (input: unknown) => Effect.Effect<unknown, EngineError>;
  readonly key: string;
  readonly schema: Schema.Schema<unknown>;
  readonly fields: Readonly<Record<string, Node>>;
  readonly tables: Tables;
  readonly prepare: Effect.Effect<
    (input: unknown) => Effect.Effect<Demand, EngineError>,
    never,
    Id
  >;
  readonly accepts?: (input: I) => void;
};

export type Resources<I, Id extends string> = {
  readonly resources?:
    | readonly Requirement<NoInfer<I>, Id>[]
    | ((input: Input<NoInfer<I>>) => readonly Requirement<NoInfer<I>, Id>[]);
};

// AI helpers resolve requests before choosing a batch handler. Keep the validated
// list intact when they pass it to Fn.make, without marking the caller's array.
const Resolved = Symbol("Resolved");

export function resolveResources<S extends Schema.Top, Id extends string>(
  schema: S,
  resources: Resources<S["Type"], Id>["resources"],
) {
  if (!resources) {
    return [];
  }

  if (typeof resources !== "function" && Resolved in resources) {
    return resources;
  }

  const scope = {};

  const requirements =
    typeof resources === "function"
      ? resources(mapField(schema, (s, path) => column(s, path, scope)) as Input<S["Type"]>)
      : resources;

  for (const resource of requirements) {
    for (const node of Object.values(resource.fields)) {
      requireScope(node, scope);
    }
  }

  return Object.assign([...requirements], { [Resolved]: true });
}

function compile(node: Node): (input: unknown) => unknown {
  if ("path" in node) {
    return (input) => readPath(input, node.path);
  }

  if ("literal" in node) {
    return () => node.literal;
  }

  if (!("args" in node)) {
    throw new TypeError("Resource requests can only use scalar input expressions");
  }

  const args = node.args.map(compile);

  switch (node.op) {
    case "caseWhen":
      return (input) => args[args[0]!(input) === true ? 1 : 2]!(input);
    case "coalesce":
      return (input) => args[0]!(input) ?? args[1]!(input);
    case "and":
      return (input) => args.every((read) => read(input));
    case "or":
      return (input) => args.some((read) => read(input));
    default:
      return (input) =>
        scalar(
          node,
          args.map((read) => read(input)),
        );
  }
}

export function make<N extends string, F extends Fields = {}, C extends Fields = F>(
  name: N,
  options?: { readonly request?: Schema.Struct<F>; readonly usage?: Schema.Struct<C> },
) {
  type D = Schema.Struct<F>["Type"];
  type Id = `Resource/${N}`;
  const service = named<{ tables: Tables; plans: readonly Query<Fields>[] }>()("Resource", name);
  const key = service.key;
  const schema = options?.request ?? Schema.Struct({} as F);
  const fields = Rec.map(schema.fields, (_, key) => ({ path: [key] }));
  const tables = policyTables(key, schema);
  const ids = new Set<string>(Object.values(tables).map((table) => table.id));
  const request = Schema.toType(schema);
  const stored = request.annotate({ parseOptions: { onExcessProperty: "error" } });
  const decode = Schema.decodeUnknownEffect(request);

  const amountSchema: Schema.Struct<NoInfer<C>> =
    options?.usage ?? (schema as unknown as Schema.Struct<C>);

  const usage = usageTable(name, amountSchema);
  const physicalCalls = resourcePhysicalCalls(name, schema, amountSchema);
  const validate = Schema.decodeUnknownEffect(Schema.toType(amountSchema));

  const recordUsage = Effect.fnUntraced(function* (amount: typeof amountSchema.Type) {
    const { physicalCallId } = yield* Execution;
    const validated = yield* validate(amount).pipe(Effect.orDie);

    for (const observe of yield* UsageObservers) {
      observe({ physicalCallId, resource: name, amount: validated });
    }
  });

  function requirement<I>(
    fields: Readonly<Record<string, Node>>,
  ): Requirement<I, Id, typeof amountSchema, typeof schema> {
    const columns = Rec.map(fields, compile);

    const project = (input: unknown) =>
      Effect.flatMap(
        Effect.try({
          try: () => Rec.map(columns, (read) => read(input)),
          catch: (cause) => EngineError.make({ cause }),
        }),
        decode,
      ).pipe(EngineError.refail);

    return {
      name,
      recordUsage,
      usageSchema: options?.usage,
      physicalCalls,
      usage,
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
    requestSchema: schema,
    layer,
    ...requirement<keyof D extends never ? unknown : D>(fields),
    request: (values: {
      [K in keyof D]: Expression<D[K], "input"> | (D[K] & (string | number | boolean | null));
    }) => requirement<unknown>(Rec.map(values, operand)),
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
