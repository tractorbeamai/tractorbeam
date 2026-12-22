import type * as Option from "effect/Option";
import * as Pipeable from "effect/Pipeable";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import type * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as Struct from "effect/Struct";

import { type Children, type Fields, mapField } from "./value.ts";

export type { Fields };

export type Columns<N extends string, F extends Fields, P extends string[] = []> = {
  readonly [K in keyof F & string]: Expression<F[K]["Type"], N, F[K]> & {
    readonly [ExpressionTypeId]: { readonly node: { readonly path: [...P, K] } };
  } & ([Children<F[K]>] extends [never] ? unknown : Columns<N, Children<F[K]>, [...P, K]>);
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
        | "or"
        | "isNotNull"
        | "isNull"
        | "isSome"
        | "isSuccess"
        | "isFailure"
        | "add"
        | "sub"
        | "mul"
        | "div"
        | "greatest"
        | "ceil"
        | "cosineSimilarity"
        | "coalesce"
        | "when";
      readonly args: readonly Node[];
    }
  | { readonly window: AggregateNode; readonly orderBy: Node; readonly partitionBy?: Node }
  | { readonly memoKey: string; readonly argument: Node }
  | { readonly call: string; readonly argument: Node };

// A registered symbol lets two copies of the SDK recognize each other's
// expressions. A string key would turn every row, which is both
// an expression and a record of columns, into a column named after the ID.
export const ExpressionTypeId: unique symbol = Symbol.for(
  "@tractorbeam/pipelines/Query/Expression",
);
export type Expression<A, R extends string, S extends Schema.Schema<A> = Schema.Schema<A>> = {
  readonly [ExpressionTypeId]: { readonly relation: R; readonly schema: S; readonly node: Node };
};

export function expression<S extends Schema.Schema<unknown>, R extends string>(
  relation: R,
  schema: S,
  node: Node,
) {
  return { [ExpressionTypeId]: { relation, schema, node } } as const;
}

type Scalar = string | number | boolean;

export type AggregateNode = {
  readonly op: "count" | "sum" | "min" | "max" | "avg" | "arrayAgg";
  readonly value: Node;
  readonly distinct: boolean;
};
const AggregateTypeId = Symbol.for("@tractorbeam/pipelines/Query/Aggregate");
type Aggregate<R extends string> = {
  readonly [AggregateTypeId]: AggregateNode;
  readonly relation?: R | undefined;
  readonly schema: Schema.Schema<unknown>;
};

export function distinct<A, R extends string, S extends Schema.Schema<A> = Schema.Schema<A>>(
  value: Expression<A, R, S>,
) {
  return { distinct: value };
}

type Argument<A, R extends string> = Expression<A, R> | { distinct: Expression<A, R> };

function aggregate<R extends string, S extends Schema.Schema<unknown>>(
  op: AggregateNode["op"],
  arg: Argument<unknown, R> | undefined,
  schema: S,
) {
  const value =
    arg && (ExpressionTypeId in arg ? arg[ExpressionTypeId] : arg.distinct[ExpressionTypeId]);

  const node: AggregateNode = {
    op,
    value: value?.node ?? { literal: 1 },
    distinct: arg !== undefined && !(ExpressionTypeId in arg),
  };

  return {
    [AggregateTypeId]: node,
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
      expression<S, R | N>(orderBy[ExpressionTypeId].relation, schema, {
        window: node,
        orderBy: orderBy[ExpressionTypeId].node,
        ...(partitionBy && { partitionBy: partitionBy[ExpressionTypeId].node }),
      }),
  };
}

export function count<R extends string = never>(arg?: Argument<unknown, R>) {
  return aggregate("count", arg, Schema.Int);
}

export function arrayAgg<R extends string, S extends Schema.Top>(
  arg: Expression<unknown, R, S> | { distinct: Expression<unknown, R, S> },
) {
  const value = ExpressionTypeId in arg ? arg : arg.distinct;
  return aggregate("arrayAgg", arg, Schema.Array(value[ExpressionTypeId].schema));
}

function numeric(op: "sum" | "min" | "max" | "avg") {
  return <R extends string>(arg: Argument<number | null, R>) =>
    aggregate(op, arg, Schema.NullOr(Schema.Finite));
}

export const sum = numeric("sum");
export const min = numeric("min");
export const max = numeric("max");
export const avg = numeric("avg");

// Which row a column was read from. `extend` and `unnest` add columns to a row,
// so later steps can still use earlier ones. A join or aggregation replaces the
// row, and then the same path means something else.
type Scope = { readonly extends?: Scope };
const scopes = new WeakMap<Node, Scope>();

function requireScope(node: Node | AggregateNode, scope: Scope) {
  if ("path" in node) {
    const origin = scopes.get(node);
    let current: Scope | undefined = scope;

    while (current && current !== origin) {
      current = current.extends;
    }

    if (origin && !current) {
      throw new TypeError(
        `Column ${node.path.join(".") || "row"} belongs to another row. Use the columns passed to this callback.`,
      );
    }

    return;
  }

  for (const child of children(node)) {
    requireScope(child, scope);
  }
}

function children(node: Node | AggregateNode): readonly (Node | AggregateNode)[] {
  if ("args" in node) {
    return node.args;
  }

  if ("argument" in node) {
    return [node.argument];
  }

  if ("window" in node) {
    return [node.window, node.orderBy, ...(node.partitionBy ? [node.partitionBy] : [])];
  }

  return "value" in node ? [node.value] : [];
}

function operand(value: Scalar | Expression<unknown, string>): Node {
  return typeof value === "object" ? value[ExpressionTypeId].node : { literal: value };
}

// Only direct column references carry a tuple path. The corresponding runtime
// facts come from the same path and operator in the predicate node.
declare const Facts: unique symbol;
type Proof<A> = { readonly [Facts]: A };
const payloadKeys = { isSome: "value", isSuccess: "success", isFailure: "failure" } as const;
type Test = "isNotNull" | "isNull" | keyof typeof payloadKeys;
type Check = Test | { readonly eq: Scalar };
type Proves<E, T> = E extends {
  readonly [ExpressionTypeId]: { readonly node: { readonly path: infer P extends string[] } };
}
  ? Proof<[[P, T]]>
  : unknown;

export function eq<
  E extends Expression<Scalar | null, string>,
  const V extends
    | (E[typeof ExpressionTypeId]["schema"]["Type"] & Scalar)
    | Expression<
        E[typeof ExpressionTypeId]["schema"]["Type"],
        E[typeof ExpressionTypeId]["relation"]
      >,
>(left: E, right: V) {
  return expression(left[ExpressionTypeId].relation, Schema.Boolean, {
    op: "eq",
    args: [left[ExpressionTypeId].node, operand(right)],
  }) as Expression<boolean, E[typeof ExpressionTypeId]["relation"], typeof Schema.Boolean> &
    (V extends Scalar ? Proves<E, { eq: V }> : unknown);
}

function binary<S extends Schema.Schema<unknown>>(
  op: "gt" | "lt" | "lte" | "add" | "sub" | "mul" | "div" | "greatest",
  schema: S,
) {
  return <R extends string>(
    left: Expression<number, R>,
    right: number | Expression<number, NoInfer<R>>,
  ) =>
    expression(left[ExpressionTypeId].relation, schema, {
      op,
      args: [left[ExpressionTypeId].node, operand(right)],
    });
}

export const gt = binary("gt", Schema.Boolean);
export const lt = binary("lt", Schema.Boolean);
export const lte = binary("lte", Schema.Boolean);
export const add = binary("add", Schema.Finite);
export const sub = binary("sub", Schema.Finite);
export const mul = binary("mul", Schema.Finite);
// Dividing by zero gives null, as in SQLite.
export const div = binary("div", Schema.NullOr(Schema.Finite));
export const greatest = binary("greatest", Schema.Finite);

export function cosineSimilarity<R extends string>(
  left: Expression<readonly number[], R>,
  right: Expression<readonly number[], NoInfer<R>>,
) {
  return expression(left[ExpressionTypeId].relation, Schema.Finite, {
    op: "cosineSimilarity",
    args: [left[ExpressionTypeId].node, right[ExpressionTypeId].node],
  });
}

export function ceil<R extends string>(value: Expression<number, R>) {
  return expression(value[ExpressionTypeId].relation, Schema.Finite, {
    op: "ceil",
    args: [value[ExpressionTypeId].node],
  });
}

export function coalesce<R extends string>(
  value: Expression<number | null, R>,
  fallback: number | Expression<number, NoInfer<R>>,
) {
  return expression(value[ExpressionTypeId].relation, Schema.Finite, {
    op: "coalesce",
    args: [value[ExpressionTypeId].node, operand(fallback)],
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

      return expression(test[ExpressionTypeId].relation, schema, {
        op: "when",
        args: [
          test[ExpressionTypeId].node,
          operand(yes),
          no === null ? { literal: null } : operand(no),
        ],
      });
    },
  };
}

function predicate<A>() {
  return <T extends Test>(op: T) =>
    <E extends Expression<A, string>>(value: E) =>
      expression(value[ExpressionTypeId].relation, Schema.Boolean, {
        op,
        args: [value[ExpressionTypeId].node],
      }) as Expression<boolean, E[typeof ExpressionTypeId]["relation"], typeof Schema.Boolean> &
        Proves<E, T>;
}

export const isNotNull = predicate<unknown>()("isNotNull");
export const isNull = predicate<unknown>()("isNull");
export const isSome = predicate<Option.Option<unknown>>()("isSome");
export const isSuccess = predicate<Result.Result<unknown, unknown>>()("isSuccess");
export const isFailure = predicate<Result.Result<unknown, unknown>>()("isFailure");

type AllFacts<Args> = Args extends [infer A, ...infer Rest]
  ? [...(A extends Proof<infer F extends unknown[]> ? F : []), ...AllFacts<Rest>]
  : [];

function logical<Op extends "and" | "or">(op: Op) {
  return <
    First extends Expression<boolean, string>,
    Rest extends Expression<boolean, First[typeof ExpressionTypeId]["relation"]>[],
  >(
    first: First,
    ...rest: Rest
  ) =>
    expression(first[ExpressionTypeId].relation, Schema.Boolean, {
      op,
      args: [first, ...rest].map(operand),
    }) as Expression<boolean, First[typeof ExpressionTypeId]["relation"], typeof Schema.Boolean> &
      (Op extends "and" ? Proof<AllFacts<[First, ...Rest]>> : unknown);
}

export const and = logical("and");
export const or = logical("or");

type Order<R extends string> = {
  readonly value: Expression<string | number | bigint, R>;
  readonly direction: "asc" | "desc";
};

export function asc<R extends string>(value: Order<R>["value"]): Order<R> {
  return { value, direction: "asc" };
}

export function desc<R extends string>(value: Order<R>["value"]): Order<R> {
  return { value, direction: "desc" };
}

type Selection<R extends string> = Record<string, Expression<unknown, R>>;

function schemasOf<P extends Selection<string>>(fields: P) {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, value[ExpressionTypeId].schema]),
  ) as Selected<P>;
}

function column<R extends string, S extends Schema.Schema<unknown>>(
  relation: R,
  schema: S,
  path: readonly string[],
  scope?: Scope,
) {
  const node = { path };

  if (scope) {
    scopes.set(node, scope);
  }

  return expression(relation, schema, node);
}

function columns<R extends string, F extends Fields>(
  relation: R,
  fields: F,
  prefix: string[] = [],
  scope?: Scope,
) {
  const make = (schema: Schema.Schema<unknown>, path: string[]) =>
    column(relation, schema, path, scope);

  return Object.fromEntries(
    Object.entries(fields).map(([key, schema]) => [key, mapField(schema, make, [...prefix, key])]),
  ) as Columns<R, F>;
}

// A narrowed native value is still an Option or Result, not a struct. Keep the
// payload schema alongside it so a later where can refine the same branch.
declare const Payload: unique symbol;
type Branch<K extends string, S extends Schema.Top> = Schema.Schema<
  K extends "value"
    ? Option.Some<S["Type"]>
    : K extends "success"
      ? Result.Success<S["Type"], never>
      : Result.Failure<never, S["Type"]>
> & { readonly [Payload]: K; readonly fields: { readonly [Key in K]: S } };

type WithoutNull<S extends Schema.Top> = S extends {
  members: readonly [infer A extends Schema.Top, typeof Schema.Null];
}
  ? WithoutNull<A>
  : null extends S["Type"]
    ? Schema.Schema<Exclude<S["Type"], null>>
    : S;

type Narrow<S extends Schema.Top, T> = T extends { eq: infer V extends Scalar }
  ? Schema.Literal<V>
  : T extends "isNull"
    ? typeof Schema.Null
    : T extends "isNotNull"
      ? WithoutNull<S>
      : T extends keyof typeof payloadKeys
        ? S extends Record<(typeof payloadKeys)[T], infer A extends Schema.Top>
          ? Branch<(typeof payloadKeys)[T], A>
          : S
        : S;

type WithFields<S extends Schema.Top, F extends Fields> = S["ast"]["_tag"] extends "Declaration"
  ? Schema.Schema<S["Type"] & Schema.Struct.Type<F>> & {
      readonly ast: S["ast"];
      readonly fields: F;
    }
  : Schema.Struct<F>;

type AtPath<S extends Schema.Top, P, T> = P extends [infer K, ...infer Rest]
  ? S extends { readonly [Payload]: infer Key extends string; fields: infer F extends Fields }
    ? Branch<Key, AtPath<F[Key], Rest, T>>
    : S extends { fields: infer F extends Fields }
      ? WithFields<S, Update<F, K, Rest, T>>
      : S extends { cases: infer Cases extends Fields }
        ? T extends { eq: infer V extends keyof Cases }
          ? Cases[V]
          : S
        : S
  : Narrow<S, T>;
type Update<F extends Fields, K, P, T> = {
  [Key in keyof F]: Key extends K ? AtPath<F[Key], P, T> : F[Key];
};
type Apply<F extends Fields, A> = A extends [[[infer K, ...infer P], infer T], ...infer Rest]
  ? Apply<Update<F, K, P, T>, Rest>
  : F;
type Filtered<R extends string, C extends Selection<R>, B> =
  B extends Proof<infer A>
    ? Columns<R, Apply<Selected<C>, A>> &
        (C extends Expression<unknown, R, Schema.Struct<infer F extends Fields>>
          ? Expression<Schema.Struct.Type<Apply<F, A>>, R, Schema.Struct<Apply<F, A>>>
          : unknown)
    : C;

// mapFields on a class returns a struct, losing its constructor. Refine the
// native declaration and expose its narrowed fields to subsequent expressions.
function nativeField(schema: Schema.Top, key: string, field: Schema.Top, fields: Fields = {}) {
  const matches = Schema.is(field);

  const checked = schema.check(
    Schema.makeFilter(
      (value) =>
        Object.hasOwn(value as object, key) && matches((value as Record<string, unknown>)[key]),
    ),
  );

  return Object.assign(checked, { fields: { ...fields, [key]: field } });
}

// Selecting a union member keeps the union's checks as well as the member's own.
function memberOf(union: Schema.Top, member: Schema.Top) {
  return union.ast.checks ? member.check(...union.ast.checks) : member;
}

function atPath(schema: Schema.Top, path: readonly string[], test: Check): Schema.Top {
  const [key, ...rest] = path;

  if (key !== undefined) {
    if (key === "_tag" && "cases" in schema && typeof test === "object") {
      const member = (schema.cases as Fields)[String(test.eq)];
      return member ? memberOf(schema, member) : schema;
    }

    if (!("fields" in schema)) {
      return schema;
    }

    const fields = schema.fields as Fields;

    if (!Object.hasOwn(fields, key)) {
      return schema;
    }

    const field = atPath(fields[key]!, rest, test);

    if (SchemaAST.isDeclaration(schema.ast)) {
      return nativeField(schema, key, field, fields);
    }

    // No fields change shape: a narrower row still satisfies the original checks' input type.
    return (schema as Schema.Struct<Fields>).mapFields((fields) => ({ ...fields, [key]: field }), {
      unsafePreserveChecks: true,
    });
  }

  if (typeof test === "object" || test === "isNull") {
    const literal: Schema.Schema<Scalar | null> =
      test === "isNull" ? Schema.Null : Schema.Literal(test.eq);

    const accepts = Schema.is(schema);
    return literal.check(Schema.makeFilter(accepts));
  }

  switch (test) {
    case "isNotNull": {
      if ("members" in schema) {
        const members = schema.members as readonly Schema.Top[];

        if (members.length === 2 && members[1]?.ast._tag === "Null") {
          return memberOf(schema, atPath(members[0]!, [], test));
        }
      }

      return Schema.is(schema)(null) ? schema.pipe(Schema.refine(Predicate.isNotNull)) : schema;
    }
    default: {
      const key = payloadKeys[test];
      const field = (schema as Schema.Top & Partial<Fields>)[key];
      return field ? nativeField(schema, key, field) : schema;
    }
  }
}

function filtered(schema: Schema.Struct<Fields>, where: Node): Schema.Struct<Fields> {
  if (!("op" in where)) {
    return schema;
  }

  if (where.op === "and") {
    return where.args.reduce(filtered, schema);
  }

  const [left, right] = where.args;

  if (!left || !("path" in left) || !left.path.length) {
    return schema;
  }

  switch (where.op) {
    case "eq":
      return right && "literal" in right && right.literal !== null
        ? (atPath(schema, left.path, { eq: right.literal }) as Schema.Struct<Fields>)
        : schema;
    case "isSome":
    case "isSuccess":
    case "isFailure":
    case "isNull":
    case "isNotNull":
      return atPath(schema, left.path, where.op) as Schema.Struct<Fields>;
    default:
      return schema;
  }
}

type Projection = Readonly<Record<string, Node>>;
export type Step =
  | { readonly where: Node }
  | { readonly select: Projection }
  | { readonly distinct: true }
  | { readonly join: Join; readonly right: RelationPlan; readonly on: Node }
  | { readonly groupBy: Projection; readonly aggregate: Readonly<Record<string, AggregateNode>> }
  | { readonly extend: Projection }
  | { readonly unnest: Node; readonly as: string }
  | {
      readonly orderBy: readonly {
        readonly node: Node;
        readonly direction: "asc" | "desc";
        // Storage writes a bigint as text, which would otherwise sort as a string.
        readonly type: "string" | "number" | "bigint";
      }[];
      readonly limit: number;
    }
  | { readonly latestBy: Node; readonly orderBy: Node };

// Every callback's result passes through here before it joins the plan.
function resolve(value: Expression<unknown, string>, scope: Scope) {
  const { node } = value[ExpressionTypeId];
  requireScope(node, scope);
  return node;
}

const project = (fields: Selection<string>, scope: Scope): Projection =>
  Rec.map(fields, (value) => resolve(value, scope));

type Selected<P extends Selection<string>> = {
  readonly [K in keyof P]: P[K][typeof ExpressionTypeId]["schema"];
};

export type RelationPlan = {
  readonly from: string;
  readonly steps: readonly Step[];
  readonly select: Projection;
};

export const Plan = Symbol.for("@tractorbeam/pipelines/Query/Plan");
export type Query<F extends Fields> = {
  readonly schema: Schema.Struct<F>;
  readonly [Plan]: RelationPlan;
};
type Input<R extends string, F extends Fields> =
  | { kind: "inbox" | "view" | "table"; id: R; schema: Schema.Struct<F> }
  | Query<F>;
type Nullable<F extends Fields> = { [K in keyof F]: Schema.NullOr<F[K]> };

// The expressions a step evaluates for each row.
export function expressions(step: Step): readonly Node[] {
  if ("join" in step) {
    return [step.on];
  }

  if ("where" in step) {
    return [step.where];
  }

  if ("unnest" in step) {
    return [step.unnest];
  }

  if ("limit" in step) {
    return step.orderBy.map(({ node }) => node);
  }

  if ("latestBy" in step) {
    return [step.latestBy, step.orderBy];
  }

  if ("groupBy" in step) {
    return [
      ...Object.values(step.groupBy),
      ...Object.values(step.aggregate).map(({ value }) => value),
    ];
  }

  if ("distinct" in step) {
    return [];
  }

  return Object.values("extend" in step ? step.extend : step.select);
}

type Window = Extract<Node, { window: AggregateNode }>;

export const windowParts = ({ partitionBy, orderBy, window }: Window): [Node, Node, Node] => [
  partitionBy ?? { literal: null },
  orderBy,
  window.value,
];

// Every window in an expression, each after the windows inside it. A step
// computes them all before its expressions read a row, whichever branches the
// rows take.
export function windowsIn(node: Node): readonly Window[] {
  if ("window" in node) {
    return [...windowParts(node).flatMap(windowsIn), node];
  }

  if ("args" in node) {
    return node.args.flatMap(windowsIn);
  }

  return "argument" in node ? windowsIn(node.argument) : [];
}

type Join = "inner" | "left" | "cross" | "semi" | "anti";
type On<R extends string, C extends Selection<R>, F extends Fields> = (
  left: Columns<R, Selected<C>>,
  right: Columns<R, F>,
) => Expression<boolean, R>;

function orderType(ast: SchemaAST.AST): "string" | "number" | "bigint" {
  if (SchemaAST.isUnion(ast)) {
    return orderType(ast.types[0]!);
  }

  if (SchemaAST.isLiteral(ast)) {
    return typeof ast.literal as "string" | "number" | "bigint";
  }

  if (SchemaAST.isBigInt(ast)) {
    return "bigint";
  }

  return SchemaAST.isNumber(ast) ? "number" : "string";
}

class Rows<R extends string, C extends Selection<R>> extends Pipeable.Class {
  readonly #from: R;
  readonly #row: C;
  readonly #steps: readonly Step[];
  readonly #scope: Scope;

  constructor(from: R, row: C, steps: readonly Step[], scope: Scope) {
    super();
    this.#from = from;
    this.#row = row;
    this.#steps = steps;
    this.#scope = scope;
  }

  where<B extends Expression<boolean, R>>(test: (row: C) => B) {
    const where = resolve(test(this.#row), this.#scope);
    const schema = filtered(Schema.Struct(schemasOf(this.#row)), where);
    const row = columns(this.#from, schema.fields, [], this.#scope);

    if (ExpressionTypeId in this.#row) {
      const original = (this.#row as Expression<unknown, R>)[ExpressionTypeId]
        .schema as Schema.Struct<Fields>;

      Object.assign(row, column(this.#from, filtered(original, where), [], this.#scope));
    }

    return new Rows(this.#from, row as Filtered<R, C, B>, [...this.#steps, { where }], this.#scope);
  }

  unnest<
    const P extends Record<string, Expression<readonly unknown[], R, Schema.$Array<Schema.Top>>>,
  >(build: (row: C) => P & Partial<Record<keyof C, never>>) {
    const fields: P = build(this.#row);
    const entries = Object.entries(fields);

    if (entries.length !== 1) {
      throw new Error("unnest needs one array. Chain unnest calls for a cross product.");
    }

    const [as, value] = entries[0]!;

    const element = { [as]: value[ExpressionTypeId].schema.value } as {
      [K in keyof P]: P[K][typeof ExpressionTypeId]["schema"]["value"];
    };

    const scope = { extends: this.#scope };

    return new Rows(
      this.#from,
      { ...this.#row, ...columns(this.#from, element, [], scope) },
      [...this.#steps, { unnest: resolve(value, this.#scope), as }],
      scope,
    );
  }

  // Relations have no presentation order. Ordering chooses membership in a bounded relation.
  orderBy(build: (row: C) => readonly [Order<R>, ...Order<R>[]]) {
    const orderBy = build(this.#row).map(({ value, direction }) => ({
      node: resolve(value, this.#scope),
      direction,
      type: orderType(value[ExpressionTypeId].schema.ast),
    }));

    return {
      limit: (limit: number) => {
        if (!Number.isSafeInteger(limit) || limit < 0) {
          throw new RangeError("limit needs a non-negative safe integer");
        }

        return new Rows(this.#from, this.#row, [...this.#steps, { orderBy, limit }], this.#scope);
      },
    };
  }

  private combine<K extends Join, F extends Fields>(
    kind: K,
    input: Input<string, F>,
    test?: On<R, C, F>,
  ) {
    const fields = input.schema.fields;

    const right: RelationPlan =
      Plan in input
        ? input[Plan]
        : { from: input.id, steps: [], select: project(columns(input.id, fields), {}) };

    const left = schemasOf(this.#row);

    const pair: Scope = {};

    const on: Node = test
      ? resolve(
          test(
            columns(this.#from, left, ["left"], pair),
            columns(this.#from, fields, ["right"], pair),
          ),
          pair,
        )
      : { literal: true };

    if (windowsIn(on).length) {
      throw new TypeError(
        "Compute the window in select before using its result in a join predicate",
      );
    }

    const step: Step = { join: kind, on, right };

    const output = (
      kind === "left" ? Struct.map(fields, Schema.NullOr) : fields
    ) as K extends "left" ? Nullable<F> : F;

    const joined = columns(
      this.#from,
      { left: Schema.Struct(left), right: Schema.Struct(output) },
      [],
      pair,
    );

    const filters = kind === "semi" || kind === "anti";

    const row = (filters ? this.#row : joined) as K extends "semi" | "anti" ? C : typeof joined;

    return new Rows(this.#from, row, [...this.#steps, step], filters ? this.#scope : pair);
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
        const aggregates: A = build(this.#row);

        const aggregate = Rec.map(aggregates, (m) => {
          requireScope(m[AggregateTypeId], this.#scope);
          return m[AggregateTypeId];
        });

        const fields = Object.fromEntries([
          ...Object.entries(group).map(([k, v]) => [k, v[ExpressionTypeId].schema]),
          ...Object.entries(aggregates).map(([k, m]) => [k, m.schema]),
        ]) as Selected<G> & { [K in keyof A]: A[K]["schema"] };

        const scope: Scope = {};

        return new Rows(
          this.#from,
          columns(this.#from, fields, [], scope),
          [...this.#steps, { groupBy: project(group, this.#scope), aggregate }],
          scope,
        ).select((r) => r);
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
    const latestBy = resolve(group(this.#row), this.#scope);
    const orderBy = resolve(order(this.#row), this.#scope);

    return new Rows(this.#from, this.#row, [...this.#steps, { latestBy, orderBy }], this.#scope);
  }

  extend<const P extends Selection<R>>(build: (row: C) => P & Partial<Record<keyof C, never>>) {
    const fields = build(this.#row);

    const scope = { extends: this.#scope };
    const bound = columns(this.#from, schemasOf<P>(fields), [], scope);

    return new Rows(
      this.#from,
      { ...this.#row, ...bound },
      [...this.#steps, { extend: project(fields, this.#scope) }],
      scope,
    );
  }

  select<const P extends Selection<R>>(
    build: (row: C) => P,
  ): Query<Selected<P>> & { readonly distinct: () => Query<Selected<P>> } {
    const fields = build(this.#row);

    const schemas = schemasOf(fields);

    const schema = Schema.Struct(schemas);

    const plan: RelationPlan = {
      from: this.#from,
      steps: this.#steps,
      select: project(fields, this.#scope),
    };

    return {
      schema,
      [Plan]: plan,
      distinct: () => ({
        schema,
        [Plan]: {
          from: this.#from,
          steps: [...plan.steps, { select: plan.select }, { distinct: true }],
          select: project(columns(this.#from, schemas), {}),
        },
      }),
    };
  }
}

export function from<R extends string = "subquery", F extends Fields = Fields>(
  relation: Input<R, F>,
) {
  const id = (Plan in relation ? relation[Plan].from : relation.id) as R;
  const { schema } = relation;
  // An empty path denotes the original input row, independent of later extensions.
  const scope: Scope = {};
  const row = column(id, schema, [], scope);

  return new Rows(
    id,
    Object.assign(row, columns(id, schema.fields, [], scope)),
    Plan in relation ? [...relation[Plan].steps, { select: relation[Plan].select }] : [],
    scope,
  );
}

// One change per occurrence. A replacement removes the old row and inserts
// its successor in the same batch. The connector decides whether to upsert.
export const Change = <A>(schema: Schema.Schema<A>) => {
  const row = Schema.toType(schema);
  return Schema.TaggedUnion({ Insert: { row }, Remove: { row } });
};

export type Change<A> =
  | { readonly _tag: "Insert"; readonly row: A }
  | { readonly _tag: "Remove"; readonly row: A };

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

// Registration needs possible dependencies even for branches with no rows.
// Only the database knows which calls a particular input actually demands.
export function calledFunctions({ [Plan]: { steps, select } }: Query<Fields>) {
  const names = new Set<string>();

  function visit(value: unknown) {
    if (value !== null && typeof value === "object") {
      if ("call" in value && typeof value.call === "string" && "argument" in value) {
        names.add(value.call);
      }

      for (const child of Object.values(value)) {
        visit(child);
      }
    }
  }

  visit(steps);
  visit(select);
  return [...names];
}

export function inputs(source: Query<Fields> | RelationPlan): Set<string> {
  const plan = Plan in source ? source[Plan] : source;
  const names = new Set([plan.from]);

  for (const step of plan.steps) {
    if ("join" in step) {
      for (const name of inputs(step.right)) {
        names.add(name);
      }
    }
  }

  return names;
}
