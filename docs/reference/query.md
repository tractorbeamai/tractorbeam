# Query

A **query** describes which rows you want from inboxes, views and other queries. Build it once, then [run it on demand](pipeline.md#query) or [keep the result current](view.md). Building the query never runs a model.

Rows form a **multiset**: duplicates count, and the result has no defined order. Two traces with identical messages still contribute two rows even when they share one classification.

The examples read these inboxes:

```ts
import {
  Inbox,
  Query,
  asc,
  avg,
  count,
  desc,
  distinct,
  eq,
  gt,
  isFailure,
  isNotNull,
  isSome,
  max,
  mul,
  sum,
} from "@tractorbeam/sdk";
import * as Schema from "effect/Schema";

const Orders = Inbox.make("Orders", {
  schema: Schema.Struct({
    id: Schema.String,
    customerId: Schema.String,
    amount: Schema.Finite,
    at: Schema.Finite,
  }),
});

const Customers = Inbox.make("Customers", {
  schema: Schema.Struct({ id: Schema.String, name: Schema.String, region: Schema.String }),
});
```

## Build a query

Start every query with `Query.from`. It accepts an inbox, a [View](view.md), a finished query or a [resource](engines.md#resources-and-scheduling-are-experimental) table.

Each step takes a callback that receives the row's columns as expressions. A struct column also exposes its fields, as in `t.analysis.category`.

`where`, `extend`, `unnest`, the joins, `latestBy` and `orderBy(...).limit(...)` return a builder you can keep extending. `select`, `aggregate` and `groupBy(...).aggregate` finish the query. Only a finished query can be read, named by a view or delivered by an outbox.

```ts
const large = Query.from(Orders)
  .where((o) => gt(o.amount, 100))
  .select((o) => ({ id: o.id, amount: o.amount }));
```

Read the inferred type of one result row from the finished query's Effect schema. Only the selected columns appear:

```ts
type LargeOrder = typeof large.schema.Type;
// { readonly id: string; readonly amount: number }
```

### where

Keeps rows whose predicate is true. Return a boolean query expression, not a JavaScript boolean.

Testing a column directly narrows its type and the output schema. For example, a left join makes both `name` and `region` nullable. `isNotNull` removes `null` only from the column you test. `isNull` keeps only `null`.

```ts
const namedCustomers = Query.from(Orders)
  .leftJoin(Customers, (o, c) => eq(o.customerId, c.id))
  .where((r) => isNotNull(r.right.name))
  .select((r) => ({ name: r.right.name, region: r.right.region }));

type NamedCustomer = typeof namedCustomers.schema.Type;
// { readonly name: string; readonly region: string | null }
```

`eq` with a literal keeps just that value. Testing the tag of a `Schema.TaggedUnion` also exposes that case's fields:

```ts
const Mail = Inbox.make("Mail", {
  schema: Schema.Struct({
    event: Schema.TaggedUnion({
      Sent: { to: Schema.String },
      Received: { from: Schema.String },
    }),
  }),
});

const sent = Query.from(Mail)
  .where((m) => eq(m.event._tag, "Sent"))
  .select((m) => ({ tag: m.event._tag, recipient: m.event.to }));

type Sent = typeof sent.schema.Type;
// { readonly tag: "Sent"; readonly recipient: string }
```

For an Effect `Option` of a `Result`, test each layer before reading its payload:

```ts
const failures = Query.from(AnalyzeTrace.logicalCalls)
  .where((c) => isSome(c.outcome))
  .where((c) => isFailure(c.outcome.value))
  .select((c) => ({ error: c.outcome.value.failure }));
```

`isSuccess` exposes `.success` instead. Selecting the entire `outcome` keeps the native Effect value. See [Analytics](../../examples/analytics/Analytics.ts) for `AnalyzeTrace`.

Successive filters and `and` combine what each test proves. `or`, comparisons between columns and tests on computed expressions don't narrow the input columns. Use `extend` to name a computed value before testing it.

### extend

Adds computed columns and keeps the existing ones. A new column cannot reuse an existing name.

```ts
const taxed = Query.from(Orders)
  .extend((o) => ({ total: mul(o.amount, 1.2) }))
  .select((o) => ({ id: o.id, total: o.total }));
```

### unnest

Name one new column for the elements of a `Schema.Array`. Each element produces a row with the original columns and the element. Duplicates count, empty arrays produce no rows, and chaining two independent arrays produces a cross product. The element keeps its schema, including nested fields.

```ts
const serious = Query.from(Suspicious)
  .unnest((t) => ({ failure: t.findings.failures }))
  .where((t) => gt(t.failure.severity, 0.5))
  .select((t) => ({ traceId: t.traceId, quote: t.failure.evidence }));
```

See [TraceMining](../../examples/trace-mining/TraceMining.ts) for `Suspicious`.

### orderBy and limit

Use `orderBy` with `limit` to choose which rows belong to a relation. The output has no presentation order. When a new order enters the top 20, an outbox removes the displaced order and inserts the newcomer.

```ts
const largest = Query.from(Orders)
  .orderBy((o) => [desc(o.amount), asc(o.id)])
  .limit(20)
  .select((o) => o);
```

Use non-null string, number or bigint keys. The full key must be unique across the input, even below the cutoff. Include a stable tie-breaker so replay produces the same winners. The limit must be a non-negative safe integer.

### select

Replaces the row with the columns you return. Return a struct column to select its fields. `.distinct()` on the result removes duplicate rows.

```ts
const regions = Query.from(Customers)
  .select((c) => ({ region: c.region }))
  .distinct();
```

### groupBy and aggregate

`groupBy` names the key columns and `aggregate` names the metrics. The result has both. With no input rows, a grouped query has no rows.

```ts
const spend = Query.from(Orders)
  .groupBy((o) => ({ customerId: o.customerId }))
  .aggregate((o) => ({ orders: count(), total: sum(o.amount), largest: max(o.amount) }));

type Spend = typeof spend.schema.Type;
// { readonly customerId: string; readonly orders: number;
//   readonly total: number | null; readonly largest: number | null }
```

`aggregate` alone is a global aggregate. It always returns one row: counts are zero and the other metrics are `null` when there are no rows.

```ts
const overall = Query.from(Orders).aggregate((o) => ({
  orders: count(),
  customers: count(distinct(o.customerId)),
  average: avg(o.amount),
}));
```

### Joins

`join`, `leftJoin` and `crossJoin` produce rows with `left` and `right` columns, so both sides keep their schemas. A left join makes every right column nullable. Select the columns you need afterwards.

```ts
const named = Query.from(Orders)
  .join(Customers, (order, customer) => eq(order.customerId, customer.id))
  .select((r) => ({ orderId: r.left.id, name: r.right.name, amount: r.left.amount }));
```

`semiJoin` keeps left rows with at least one match, and `antiJoin` keeps left rows with none. Both keep only the left columns and never multiply a left row by its number of matches.

```ts
const quiet = Query.from(Customers)
  .antiJoin(Orders, (customer, order) => eq(customer.id, order.customerId))
  .select((c) => ({ id: c.id }));
```

The right side accepts the same inputs as `Query.from`. `crossJoin` takes only that input and pairs every left row with every right row.

### latestBy

Keeps one row per group: the one with the largest order value. Use a string, number or boolean as the group key. The order must be a number or `bigint`, unique within each group; even a tie below the maximum fails evaluation.

```ts
const lastOrder = Query.from(Orders)
  .latestBy(
    (o) => o.customerId,
    (o) => o.at,
  )
  .select((o) => ({ customerId: o.customerId, at: o.at }));
```

Filter after `latestBy` when the latest event can be a deletion. Filtering first would bring back an earlier version. See [Changing results](../changes.md) for a cancellation that removes a booking from a review queue.

### Running windows

Call `.over` on `count`, `sum`, `min`, `max` or `avg` to compute a running value from the first row through the current row. `orderBy` takes a number or `bigint` expression, unique within each partition. `partitionBy` starts a separate running value per key. The window orders the calculation, not the output.

```ts
const running = Query.from(Orders).select((o) => ({
  id: o.id,
  spent: sum(o.amount).over({ orderBy: o.at, partitionBy: o.customerId }),
}));
```

### Outputs

Pass a finished query to `pipeline.query` for a finite evaluation, to a [View](view.md) for a continuously readable result, or to an [Outbox](outbox.md) for continuous delivery. You can reuse one query for all three.

### Queries over queries

Pass a finished query to `Query.from` to keep building on it:

```ts
const bigSpenders = Query.from(spend)
  .where((s) => gt(s.orders, 10))
  .select((s) => ({ customerId: s.customerId }));
```

## Scalar operators

Import these from `@tractorbeam/sdk`. This is the complete set.

| Operator                            | Result                                                 |
| ----------------------------------- | ------------------------------------------------------ |
| `eq(a, b)`                          | `a` equals `b`. Both are strings, numbers or booleans. |
| `gt(a, b)`, `lt(a, b)`, `lte(a, b)` | Numeric comparison.                                    |
| `and(a, ...rest)`                   | All arguments are true.                                |
| `or(a, ...rest)`                    | At least one argument is true.                         |
| `isNotNull(a)`                      | `a` is not `null`.                                     |
| `isNull(a)`                         | `a` is `null`.                                         |
| `isSome(a)`                         | The `Option` contains a value.                         |
| `isSuccess(a)`                      | The `Result` is a success.                             |
| `isFailure(a)`                      | The `Result` is a failure.                             |
| `add`, `sub`, `mul`, `div`          | Arithmetic on numbers.                                 |
| `greatest(a, b)`                    | The larger number.                                     |
| `ceil(a)`                           | Rounds up.                                             |
| `coalesce(a, fallback)`             | A nullable number, with a numeric fallback for `null`. |
| `when(test, yes).otherwise(no)`     | Chooses between two numbers. `no` can also be `null`.  |

The second argument of a comparison or arithmetic operator can be a literal or an expression. A [Fn](fn.md) call is also an expression.

## Aggregates

| Aggregate | Result |
| --- | --- |
| `count()` | Number of rows. |
| `count(column)` | Number of non-null values. |
| `count(distinct(column))` | Number of distinct non-null values. |
| `sum`, `min`, `max`, `avg` | Number, or `null` when there is no value. Each also accepts `distinct(column)`. |

## Changes

Outbox deliveries and subscriptions describe changes with `Query.Change`, one per row occurrence. Use `Query.Change(schema)` for the Effect schema or `Query.Change<A>` for the TypeScript type:

```ts
const LargeOrderChange = Query.Change(large.schema);
type LargeOrderChange = Query.Change<LargeOrder>;
// | { readonly _tag: "Insert"; readonly row: LargeOrder }
// | { readonly _tag: "Remove"; readonly row: LargeOrder }
```

A replacement is a `Remove` of the old row and an `Insert` of the new one in the same batch.
