import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Pipeable from "effect/Pipeable";
import * as Schema from "effect/Schema";

import { Transaction } from "./internal/Database.ts";
import { ZSet } from "./ZSet.ts";

export type Fields = Record<string, Schema.Schema<unknown>>;

type Columns<N extends string, F extends Fields> = {
  readonly [K in keyof F]: Expression<F[K]["Type"], N, F[K]>;
};

export type Node =
  | { readonly path: readonly string[] }
  | { readonly literal: string | number | boolean }
  | { readonly op: "eq" | "gt" | "and" | "isNotNull"; readonly args: readonly Node[] }
  | { readonly call: string; readonly argument: Node };

export const Expr = Symbol("Expression");
export type Expression<A, R extends string, S extends Schema.Schema<A> = Schema.Schema<A>> = {
  readonly [Expr]: { readonly relation: R; readonly schema: S; readonly node: Node };
};

export function expression<S extends Schema.Schema<unknown>, R extends string>(
  relation: R,
  schema: S,
  node: Node,
) {
  return { [Expr]: { relation, schema, node } } as const;
}

type Scalar = string | number | boolean;

function operand(value: Scalar | Expression<unknown, string>): Node {
  return typeof value === "object" ? value[Expr].node : { literal: value };
}

export function eq<A extends Scalar, R extends string>(
  left: Expression<A, R>,
  right: NoInfer<A> | Expression<NoInfer<A>, NoInfer<R>>,
) {
  return expression(left[Expr].relation, Schema.Boolean, {
    op: "eq",
    args: [left[Expr].node, operand(right)],
  });
}

export function gt<R extends string>(
  left: Expression<number, R>,
  right: number | Expression<number, NoInfer<R>>,
) {
  return expression(left[Expr].relation, Schema.Boolean, {
    op: "gt",
    args: [left[Expr].node, operand(right)],
  });
}

export function isNotNull<R extends string>(value: Expression<unknown, R>) {
  return expression(value[Expr].relation, Schema.Boolean, {
    op: "isNotNull",
    args: [value[Expr].node],
  });
}

export function and<R extends string>(
  first: Expression<boolean, R>,
  ...rest: Expression<boolean, NoInfer<R>>[]
) {
  return expression(first[Expr].relation, Schema.Boolean, {
    op: "and",
    args: [first, ...rest].map(operand),
  });
}

type Selection<R extends string> = Record<string, Expression<unknown, R>>;
type Bound<R extends string, P extends Selection<R>> = {
  readonly [K in keyof P]: P[K][typeof Expr]["schema"] extends Schema.Struct<infer F extends Fields>
    ? Columns<R, F>
    : P[K];
};

function columns<R extends string, F extends Fields>(
  relation: R,
  fields: F,
  prefix: string[] = [],
) {
  return Object.fromEntries(
    Object.entries(fields).map(([key, schema]) => [
      key,
      expression(relation, schema, { path: [...prefix, key] }),
    ]),
  ) as Columns<R, F>;
}

type Projection = Readonly<Record<string, Node>>;
type Step =
  | { readonly where: Node }
  | { readonly extend: Projection }
  | { readonly latestBy: Node; readonly orderBy: Node };

function project(fields: Selection<string>): Projection {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value[Expr].node]));
}

export const Plan = Symbol("Query");

type Selected<P extends Selection<string>> = {
  readonly [K in keyof P]: P[K][typeof Expr]["schema"];
};

export type Query<F extends Fields> = {
  readonly [Plan]: Schema.Struct<F>;
  readonly from: string;
  readonly steps: readonly Step[];
  readonly select: Projection;
};

class Rows<R extends string, C> extends Pipeable.Class {
  readonly #from: R;
  readonly #row: C;
  readonly #steps: readonly Step[];

  constructor(from: R, row: C, steps: readonly Step[]) {
    super();
    this.#from = from;
    this.#row = row;
    this.#steps = steps;
  }

  where(test: (row: C) => Expression<boolean, R>) {
    const where = test(this.#row)[Expr].node;
    return new Rows(this.#from, this.#row, [...this.#steps, { where }]);
  }

  // TODO: Lower to per-group top-1 with retractions. Require a total order within
  // each group so replay and physical completion order cannot change the winner.
  latestBy(
    group: (row: C) => Expression<Scalar, R>,
    order: (row: C) => Expression<number | bigint, R>,
  ) {
    return new Rows(this.#from, this.#row, [
      ...this.#steps,
      {
        latestBy: group(this.#row)[Expr].node,
        orderBy: order(this.#row)[Expr].node,
      },
    ]);
  }

  extend<const P extends Selection<R>>(build: (row: C) => P & Partial<Record<keyof C, never>>) {
    const fields = build(this.#row);

    const bound = Object.fromEntries(
      Object.entries(fields).map(([key, value]) => {
        const { schema } = value[Expr];
        const ref = expression(this.#from, schema, { path: [key] });

        if ("fields" in schema) {
          Object.assign(ref, columns(this.#from, schema.fields as Fields, [key]));
        }

        return [key, ref];
      }),
    ) as Bound<R, P>;

    return new Rows(this.#from, { ...this.#row, ...bound }, [
      ...this.#steps,
      { extend: project(fields) },
    ]);
  }

  exists() {
    return this.select(() => ({})).exists();
  }

  select<const P extends Selection<R>>(build: (row: C) => P) {
    const fields = build(this.#row);

    const schemas = Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [key, value[Expr].schema]),
    ) as Selected<P>;

    const query: Query<Selected<P>> = {
      [Plan]: Schema.Struct(schemas),
      from: this.#from,
      steps: this.#steps,
      select: project(fields),
    };

    const collect = () =>
      Effect.flatMap(Transaction, (tx) =>
        Effect.flatMap(tx.query(query), Schema.decodeUnknownEffect(ZSet.schema(query[Plan]))),
      );

    // Z-sets have no implicit order. Use first only when any witness suffices.
    // TODO: Push witness lookup into the adapter without losing read validation.
    const first = () =>
      Effect.map(collect(), (rows) =>
        Option.fromNullishOr(rows.find(([, weight]) => weight > 0n)?.[0]),
      );

    return {
      ...query,
      collect,
      first,
      exists: () => Effect.map(first(), Option.isSome),
      stream: () => ({ ...query, mode: { kind: "stream" } as const }),
      materialize: () => ({ ...query, mode: { kind: "materialize" } as const }),
    };
  }
}

export function from<R extends string, F extends Fields>(relation: {
  kind: "inbox" | "view" | "table";
  id: R;
  schema: Schema.Struct<F>;
}) {
  // An empty path denotes the original input row, independent of later extensions.
  const row = expression(relation.id, relation.schema, { path: [] });
  return new Rows(
    relation.id,
    Object.assign(row, columns(relation.id, relation.schema.fields)),
    [],
  );
}

// Both modes deliver deltas. Materialization also retains the integrated Z-set,
// including multiplicities. Only a destination doing keyed upserts needs a key.
// TODO: Specify snapshot reads at a committed frontier and handoff to live deltas.
export type Mode = { readonly kind: "stream" } | { readonly kind: "materialize" };

export type Output<P extends Fields, F extends Fields> =
  | { schema?: never; query: Query<P> & Query<NoInfer<F>> }
  | {
      schema: Schema.Struct<F>;
      query: Query<P> &
        (Schema.Struct.Type<P> extends Schema.Struct.Type<NoInfer<F>>
          ? Exclude<keyof P, keyof F> extends never
            ? unknown
            : never
          : never);
    };
