import * as Pipeable from "effect/Pipeable";
import * as Schema from "effect/Schema";

export type Fields = Record<string, Schema.Schema<unknown>>;

type Columns<N extends string, F extends Fields> = {
  readonly [K in keyof F]: Expression<F[K]["Type"], N, F[K]> &
    (F[K] extends Schema.Struct<infer Inner extends Fields> ? Columns<N, Inner> : unknown);
};

export type Node =
  | { readonly path: readonly string[] }
  | { readonly literal: Scalar | null }
  | {
      readonly op:
        | "eq"
        | "gt"
        | "lt"
        | "lte"
        | "and"
        | "isNotNull"
        | "add"
        | "sub"
        | "mul"
        | "div"
        | "greatest"
        | "ceil"
        | "coalesce"
        | "when";
      readonly args: readonly Node[];
    }
  | { readonly window: Reduction; readonly orderBy: Node; readonly partitionBy?: Node }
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

export type Reduction = {
  readonly op: "count" | "sum" | "min" | "max" | "avg";
  readonly value: Node;
  readonly distinct: boolean;
};
type Aggregate<R extends string> = {
  readonly reduction: Reduction;
  readonly relation?: R | undefined;
  readonly schema: Schema.Schema<unknown>;
};

export function distinct<A, R extends string>(value: Expression<A, R>) {
  return { distinct: value };
}

type Argument<A, R extends string> = Expression<A, R> | { distinct: Expression<A, R> };

function reduce<R extends string, S extends Schema.Schema<unknown>>(
  op: Reduction["op"],
  arg: Argument<unknown, R> | undefined,
  schema: S,
) {
  const value = arg && (Expr in arg ? arg[Expr] : arg.distinct[Expr]);

  const reduction: Reduction = {
    op,
    value: value?.node ?? { literal: 1 },
    distinct: arg !== undefined && !(Expr in arg),
  };

  return {
    reduction,
    relation: value?.relation,
    schema,
    // ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW. Require a total order per partition.
    over: <N extends string>({
      orderBy,
      partitionBy,
    }: {
      orderBy: Expression<number | bigint, N>;
      partitionBy?: Expression<unknown, N>;
    }) =>
      expression<S, R | N>(orderBy[Expr].relation, schema, {
        window: reduction,
        orderBy: orderBy[Expr].node,
        ...(partitionBy && { partitionBy: partitionBy[Expr].node }),
      }),
  };
}

export function count<R extends string = never>(arg?: Argument<unknown, R>) {
  return reduce("count", arg, Schema.Int);
}

function numeric(op: "sum" | "min" | "max" | "avg") {
  return <R extends string>(arg: Argument<number | null, R>) =>
    reduce(op, arg, Schema.NullOr(Schema.Finite));
}

export const sum = numeric("sum");
export const min = numeric("min");
export const max = numeric("max");
export const avg = numeric("avg");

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

function binary<S extends Schema.Schema<unknown>>(
  op: "gt" | "lt" | "lte" | "add" | "sub" | "mul" | "div" | "greatest",
  schema: S,
) {
  return <R extends string>(
    left: Expression<number, R>,
    right: number | Expression<number, NoInfer<R>>,
  ) => expression(left[Expr].relation, schema, { op, args: [left[Expr].node, operand(right)] });
}

export const gt = binary("gt", Schema.Boolean);
export const lt = binary("lt", Schema.Boolean);
export const lte = binary("lte", Schema.Boolean);
export const add = binary("add", Schema.Finite);
export const sub = binary("sub", Schema.Finite);
export const mul = binary("mul", Schema.Finite);
export const div = binary("div", Schema.Finite);
export const greatest = binary("greatest", Schema.Finite);

export function ceil<R extends string>(value: Expression<number, R>) {
  return expression(value[Expr].relation, Schema.Finite, { op: "ceil", args: [value[Expr].node] });
}

export function coalesce<R extends string>(
  value: Expression<number | null, R>,
  fallback: number | Expression<number, NoInfer<R>>,
) {
  return expression(value[Expr].relation, Schema.Finite, {
    op: "coalesce",
    args: [value[Expr].node, operand(fallback)],
  });
}

export function when<R extends string>(
  test: Expression<boolean, R>,
  yes: number | Expression<number, NoInfer<R>>,
) {
  return {
    otherwise: <A extends number | Expression<number, R> | null>(no: A) => {
      const schema = (no === null ? Schema.NullOr(Schema.Finite) : Schema.Finite) as Schema.Schema<
        number | Extract<A, null>
      >;

      return expression(test[Expr].relation, schema, {
        op: "when",
        args: [test[Expr].node, operand(yes), no === null ? { literal: null } : operand(no)],
      });
    },
  };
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
  | { readonly select: Projection }
  | { readonly distinct: true }
  | { readonly join: Join; readonly right: RelationPlan; readonly on: Node }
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

export type RelationPlan = {
  readonly from: string;
  readonly steps: readonly Step[];
  readonly select: Projection;
};

export type Query<F extends Fields> = RelationPlan & { readonly [Plan]: Schema.Struct<F> };
type Input<R extends string, F extends Fields> =
  | { kind: "inbox" | "view" | "table"; id: R; schema: Schema.Struct<F> }
  | Query<F>;
type Nullable<F extends Fields> = { [K in keyof F]: Schema.NullOr<F[K]> };
type Join = "inner" | "left" | "cross" | "semi" | "anti";
type On<R extends string, C extends Selection<R>, F extends Fields> = (
  left: Columns<R, Selected<C>>,
  right: Columns<R, F>,
) => Expression<boolean, R>;

function finish<F extends Fields>(query: Query<F>) {
  return {
    ...query,
    stream: () => ({ ...query, mode: { kind: "stream" } as const }),
    materialize: () => ({ ...query, mode: { kind: "materialize" } as const }),
  };
}

class Rows<R extends string, C extends Selection<R>> extends Pipeable.Class {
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

  private combine<K extends Join, F extends Fields>(
    kind: K,
    input: Input<string, F>,
    test?: On<R, C, F>,
  ) {
    const fields = Plan in input ? input[Plan].fields : input.schema.fields;

    const right: RelationPlan =
      Plan in input
        ? { from: input.from, steps: input.steps, select: input.select }
        : { from: input.id, steps: [], select: project(columns(input.id, fields)) };

    const left = schemasOf(this.#row);

    const on = test?.(columns(this.#from, left, ["left"]), columns(this.#from, fields, ["right"]))[
      Expr
    ].node ?? { literal: true };

    const step: Step = { join: kind, on, right };

    const output = (
      kind === "left"
        ? Object.fromEntries(Object.entries(fields).map(([k, s]) => [k, Schema.NullOr(s)]))
        : fields
    ) as K extends "left" ? Nullable<F> : F;

    const joined = columns(this.#from, { left: Schema.Struct(left), right: Schema.Struct(output) });

    const row = (kind === "semi" || kind === "anti" ? this.#row : joined) as K extends
      | "semi"
      | "anti"
      ? C
      : typeof joined;

    return new Rows(this.#from, row, [...this.#steps, step]);
  }

  join<F extends Fields>(input: Input<string, F>, on: On<R, C, F>) {
    return this.combine("inner", input, on);
  }
  leftJoin<F extends Fields>(input: Input<string, F>, on: On<R, C, F>) {
    return this.combine("left", input, on);
  }
  semiJoin<F extends Fields>(input: Input<string, F>, on: On<R, C, F>) {
    return this.combine("semi", input, on);
  }
  antiJoin<F extends Fields>(input: Input<string, F>, on: On<R, C, F>) {
    return this.combine("anti", input, on);
  }
  crossJoin<F extends Fields>(input: Input<string, F>) {
    return this.combine("cross", input);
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
      ...finish(query),
      distinct: () =>
        finish({
          ...query,
          steps: [...query.steps, { select: query.select }, { distinct: true }],
          select: project(columns(this.#from, schemas)),
        }),
    };
  }
}

export function from<R extends string = "subquery", F extends Fields = Fields>(
  relation: Input<R, F>,
) {
  const id = (Plan in relation ? relation.from : relation.id) as R;
  const schema = Plan in relation ? relation[Plan] : relation.schema;
  // An empty path denotes the original input row, independent of later extensions.
  const row = expression(id, schema, { path: [] });
  return new Rows(
    id,
    Object.assign(row, columns(id, schema.fields)),
    Plan in relation ? [...relation.steps, { select: relation.select }] : [],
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
