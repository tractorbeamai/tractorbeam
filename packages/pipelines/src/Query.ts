import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { Fields, Query as Definition } from "./internal/query/query.ts";

/** Keep the input schema beside a query builder so the CLI can decode its flags. */
export function makeParametric<
  P extends Record<string, Schema.Codec<unknown, string>>,
  F extends Fields,
>(fields: P, build: (input: Schema.Struct.Type<P>) => Definition<F>) {
  const decode = Schema.decodeUnknownEffect(Schema.Struct(fields));
  return Object.assign(build, {
    parameters: Object.keys(fields),
    decode: (values: unknown) => Effect.map(decode(values), build),
  });
}

export {
  from,
  Change,
  add,
  and,
  arrayAgg,
  asc,
  avg,
  caseWhen,
  ceil,
  coalesce,
  cosineSimilarity,
  count,
  desc,
  distinct,
  div,
  eq,
  greatest,
  gt,
  inArray,
  isFailure,
  isNotNull,
  isNull,
  isSome,
  isSuccess,
  lt,
  lte,
  max,
  min,
  mul,
  or,
  sub,
  sum,
  type Columns,
  type Expression,
  type Fields,
  type Output,
  type Query,
} from "./internal/query/query.ts";
