import * as Pipeable from "effect/Pipeable";
import * as Schema from "effect/Schema";

export type Fields = Record<string, Schema.Schema<unknown>>;

type Columns<N extends string, F extends Fields> = {
  readonly [K in keyof F]: Expression<F[K]["Type"], N, F[K]> &
    (F[K] extends Schema.Struct<infer Inner extends Fields> ? Columns<N, Inner> : unknown);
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

type Reduction = { op: "count" } | { op: "sum" | "min" | "max" | "countDistinct"; value: Node };
type Aggregate<R extends string> = {
  readonly reduction: Reduction;
  readonly relation?: R;
  readonly schema: Schema.Schema<unknown>;
};

export const count = () => ({ reduction: { op: "count" }, schema: Schema.Int }) as const;

export function countDistinct<R extends string>(value: Expression<unknown, R>) {
  return {
    reduction: { op: "countDistinct", value: value[Expr].node },
    relation: value[Expr].relation,
    schema: Schema.Int,
  } as const;
}

export function sum<R extends string>(value: Expression<number, R>) {
  return {
    reduction: { op: "sum", value: value[Expr].node },
    relation: value[Expr].relation,
    schema: Schema.Finite,
  } as const;
}

function extreme(op: "min" | "max") {
  return <R extends string>(value: Expression<number, R>) =>
    ({
      reduction: { op, value: value[Expr].node },
      relation: value[Expr].relation,
      schema: Schema.NullOr(Schema.Finite),
    }) as const;
}

export const min = extreme("min");
export const max = extreme("max");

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

function schemasOf<P extends Selection<string>>(fields: P) {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, value[Expr].schema]),
  ) as Selected<P>;
}

function columns<R extends string, F extends Fields>(
  relation: R,
  fields: F,
  prefix: string[] = [],
) {
  return Object.fromEntries(
    Object.entries(fields).map(([key, schema]) => {
      const path = [...prefix, key];
      const ref = expression(relation, schema, { path });

      if ("fields" in schema) {
        Object.assign(ref, columns(relation, schema.fields as Fields, path));
      }

      return [key, ref];
    }),
  ) as Columns<R, F>;
}

type Projection = Readonly<Record<string, Node>>;
type Step =
  | { readonly where: Node }
  | { readonly groupBy: Projection; readonly aggregate: Readonly<Record<string, Reduction>> }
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

  groupBy<const G extends Selection<R>>(keys: (row: C) => G) {
    const group = keys(this.#row);
    return {
      aggregate: <const A extends Record<string, Aggregate<R>>>(
        build: (row: C) => A & Partial<Record<keyof G, never>>,
      ) => {
        const metrics: A = build(this.#row);

        const aggregate = Object.fromEntries(
          Object.entries(metrics).map(([k, m]) => [k, m.reduction]),
        );

        const fields = Object.fromEntries([
          ...Object.entries(group).map(([k, v]) => [k, v[Expr].schema]),
          ...Object.entries(metrics).map(([k, m]) => [k, m.schema]),
        ]) as Selected<G> & { [K in keyof A]: A[K]["schema"] };

        const row = columns(this.#from, fields);
        return new Rows(this.#from, row, [
          ...this.#steps,
          { groupBy: project(group), aggregate },
        ]).select((r) => r);
      },
    };
  }

  aggregate<const A extends Record<string, Aggregate<R>>>(build: (row: C) => A) {
    return this.groupBy(() => ({})).aggregate(build);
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

    const bound = columns(this.#from, schemasOf<P>(fields));

    return new Rows(this.#from, { ...this.#row, ...bound }, [
      ...this.#steps,
      { extend: project(fields) },
    ]);
  }

  select<const P extends Selection<R>>(build: (row: C) => P) {
    const fields = build(this.#row);

    const schemas = schemasOf(fields);

    const query: Query<Selected<P>> = {
      [Plan]: Schema.Struct(schemas),
      from: this.#from,
      steps: this.#steps,
      select: project(fields),
    };

    return {
      ...query,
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

// One change per occurrence. A replacement removes the old row and inserts
// its successor in the same batch. The connector decides whether to upsert.
export const Change = <A>(schema: Schema.Schema<A>) => {
  const row = Schema.toType(schema);
  return Schema.TaggedUnion({ Insert: { row }, Remove: { row } });
};

export type Change<A> = ReturnType<typeof Change<A>>["Type"];

// Both modes deliver changes. Materialization also promises a readable snapshot.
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
