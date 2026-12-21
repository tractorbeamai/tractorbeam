import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";

import type { Fields, Query } from "./query.ts";
import { named } from "./service.ts";

// One snapshot per resource. Demand is per computation, consumption per physical call.
// A batch can cost one slot, one request and the sum of its inputs' tokens. GPU memory
// may instead depend on the longest padded input. Row multiplicity measures consumers;
// a single generic weight cannot express any of these costs reliably.
export type State<D> = {
  readonly demands: Arr.NonEmptyReadonlyArray<D>;
  readonly now: number;
  readonly read: <F extends Fields>(query: Query<F>) => readonly Schema.Struct.Type<F>[];
};

// Impossible means no future observation can admit this grouping. A temporary
// shortage waits for a queue change or an absolute clock observation instead.
export type Evaluation =
  | { readonly status: "ready"; readonly preference?: number }
  | { readonly status: "waiting"; readonly recheckAt?: number }
  | { readonly status: "impossible" };

// Evaluation spends nothing. Never block inside Fn.run on a scheduling resource:
// the worker would occupy a slot while the user sees a misleading Running state.
// TODO: Explore Kubernetes-style reserve/unreserve across resources. Roll back partial
// claims idempotently and expire abandoned leases. Return concurrency slots on finish,
// but don't refund provider usage already spent. A clock or capacity change should wake
// deferred work for rechecking, not grant permission. Distinguish impossible demands.
export type Policy<D> = (state: State<D>) => Evaluation;

export type Prepared = {
  readonly demands: readonly unknown[];
  readonly check: (
    indices: Arr.NonEmptyReadonlyArray<number>,
    state: Omit<State<never>, "demands">,
  ) => Evaluation;
};

export type Binding = {
  readonly key: string;
  readonly tables: Record<"active" | "admitted" | "pending", { readonly id: string }>;
  readonly prepare: (inputs: readonly unknown[]) => Effect.Effect<Prepared, Schema.SchemaError>;
};

export type Requirement<I, Id extends string = string> = {
  readonly key: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly setup: Effect.Effect<Binding, never, Id>;
  readonly accepts?: (input: I) => void;
};

export function make<N extends string, F extends Schema.Struct.Fields = {}>(
  name: N,
  demand?: Schema.Struct<F>,
) {
  type D = Schema.Struct<F>["Type"];
  type Id = `Resource/${N}`;
  const service = named<Policy<D>>()("Resource", name);
  // Assignments reads each resource's usage tables under its service key.
  const key = service.key as `@tractorbeam/sdk/${Id}`;
  const schema = Schema.Struct((demand?.fields ?? {}) as F);
  const fields = Rec.map(schema.fields, (_, key) => key);
  // Each logical input contributes a row. A grant groups the rows charged
  // together, including a fresh charge when the engine redelivers a batch.
  const grant = Schema.Struct({ grant: Schema.Int, at: Schema.Finite, demand: schema });

  const tables = {
    active: { kind: "table", id: `${key}/active`, schema: grant } as const,
    admitted: { kind: "table", id: `${key}/admitted`, schema: grant } as const,
    pending: {
      kind: "table",
      id: `${key}/pending`,
      schema: Schema.Struct({ demand: schema }),
    } as const,
  };

  const decode = schema.pipe(Schema.toType, Schema.Array, Schema.decodeUnknownEffect);

  function requirement<I>(fields: Readonly<Record<string, string>>): Requirement<I, Id> {
    return {
      key,
      fields,
      setup: Effect.map(service, (policy) => ({
        key,
        tables,
        prepare(inputs) {
          const rows = inputs.map((input) =>
            Rec.map(fields, (field) =>
              Predicate.hasProperty(input, field) ? input[field] : undefined,
            ),
          );

          return Effect.map(decode(rows), (demands) => ({
            demands,
            check: (indices, state) =>
              policy({ ...state, demands: Arr.map(indices, (index) => demands[index]!) }),
          }));
        },
      })),
    };
  }

  return Object.assign(service, {
    demand: schema,
    ...tables,
    ...requirement<keyof D extends never ? unknown : D>(fields),
    layer: (policy: Policy<D>) => Layer.succeed(service, policy),
    require: <const M extends { [K in keyof D]: string }>(mapping: M) =>
      requirement<{ [K in keyof D as M[K]]: D[K] }>(mapping),
  });
}

// Compose facts, not winners. With room for one call each, quota can prefer A while
// a tenant budget prefers B. Intersecting those choices stalls both feasible calls.
// Any impossible wins; otherwise any waiting wins with the earliest future recheck;
// otherwise ready with summed preference. Stops reading at the first impossible.
// TODO: Compare aging vs. fair share when warm-prefix preference starves cold tenants.
export function combine(evaluations: Iterable<Evaluation>, now: number): Evaluation {
  let waiting = false;
  let deadline = Infinity;
  let preference = 0;

  for (const result of evaluations) {
    if (result.status === "impossible") {
      return result;
    }

    if (result.status === "waiting") {
      waiting = true;

      if (result.recheckAt !== undefined && result.recheckAt > now) {
        deadline = Math.min(deadline, result.recheckAt);
      }
    } else {
      preference += result.preference ?? 0;
    }
  }

  if (!waiting) {
    return { status: "ready", preference };
  }

  return Number.isFinite(deadline)
    ? { status: "waiting", recheckAt: deadline }
    : { status: "waiting" };
}

export function all<D>(...policies: readonly Policy<D>[]): Policy<D> {
  return (state) =>
    combine(
      policies.values().map((policy) => policy(state)),
      state.now,
    );
}
