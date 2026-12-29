# Query

A **query** describes how to compute a result from inboxes, views and other queries. You can [run it on demand](pipeline.md#run-a-query) or [keep the result current](view.md). Building the query doesn't run it.

For example, if your dashboard shows a spike in timeouts, you'll want to know which sessions to investigate. With `Failures` and `Classify` from [Getting started](../getting-started.md), filter by the classifier's answer and keep the trace ID:

```ts
const timeouts = Query.from(Failures)
  .where((f) => eq(Classify.call(f.message), "timeout"))
  .select((f) => ({ traceId: f.traceId }));
```

Traces `a` and `c` have the same message, so they share one classification. Both IDs still appear. Even if you selected just the message, you'd get two copies of `"Request timed out"`. Query results form a **multiset**: [duplicates count](../concepts/queries-and-results.md) and the rows have no defined order.

## Example data

The operator examples below use orders and customers so you can try joins, totals and rankings without a model:

```ts
import {
  Inbox,
  Query,
  arrayAgg,
  asc,
  avg,
  caseWhen,
  count,
  desc,
  distinct,
  eq,
  gt,
  isNotNull,
  max,
  mul,
  sum,
} from "@tractorbeam/pipelines";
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

Start with `Query.from` and the rows you want to read. You can use an inbox, a [view](view.md), a finished query, [function history](fn.md#inspect-missing-results) or [outbox history](outbox.md#inspect-deliveries).

For example, to find orders over 100, first decide which rows to keep with `where`. Then choose the columns to return with `select`:

```ts
const large = Query.from(Orders)
  .where((o) => gt(o.amount, 100))
  .select((o) => ({ id: o.id, amount: o.amount }));
```

The `o` in each callback represents the columns of an order, not a particular order. Use only the columns a callback receives: one saved from another query, or from before a join or aggregation, throws when you build the query. `gt(o.amount, 100)` builds a comparison for the engine to evaluate later. A struct column also exposes its fields as expressions, as in `t.analysis.category`.

Read the inferred type of one result row from the finished query's Effect schema. Only the selected columns appear:

```ts
type LargeOrder = typeof large.schema.Type;
// { readonly id: string; readonly amount: number }
```

You can add more steps before choosing your output:

- `where`, `whereExists`, `whereNotExists`, `unnest`, the joins, `distinctOn` and `orderBy(...).limit(...)` return a builder that takes more steps.
- `select`, `aggregate` and `groupBy(...).aggregate` finish the query. Only a finished query can be read, named by a view or delivered by an outbox.

### where

Use `where` to keep rows that pass a test. Return a boolean query expression, not a JavaScript boolean.

Testing a column directly can also narrow its type and the output schema. For example, a left join keeps orders without a matching customer, so both `name` and `region` can be `null`. Watch what happens to their types when you check just the name:

```ts
const namedCustomers = Query.from(Orders)
  .leftJoin(Customers, (o, c) => eq(o.customerId, c.id))
  .where((r) => isNotNull(r.right.name))
  .select((r) => ({ name: r.right.name, region: r.right.region }));

type NamedCustomer = typeof namedCustomers.schema.Type;
// { readonly name: string; readonly region: string | null }
```

`isNotNull` removes `null` only from the column you test. Here `region` is still nullable. `isNull` does the opposite and keeps only `null`.

An optional field inside an object column reads as `null` when it's missing. Test it with `isNotNull` before you compare it or do arithmetic with it, or give it a default with `coalesce`.

`eq` with a literal keeps just that value. For a `Schema.TaggedUnion`, testing the tag also exposes that case's fields. Here only sent messages have a recipient, so filter on `"Sent"` before reading `to`:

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

In [function history](fn.md#inspect-missing-results), only a failed call has an error to read. Filter by the status tag before selecting the error:

```ts
const failures = Query.from(AnalyzeTrace.logicalCalls)
  .where((c) => eq(c.status._tag, "Failed"))
  .select((c) => ({ error: c.status.error }));
```

Filtering with `eq(c.status._tag, "Succeeded")` lets you select `c.status.value` instead. See [Analytics](../../examples/analytics/src/Analytics.ts) for `AnalyzeTrace`.

Successive filters and `and` combine what each test proves. `or`, `inArray`, comparisons between columns and tests on computed expressions don't narrow the input columns. To narrow a computed value, [name it in a subquery](#use-a-computed-column-in-a-later-step) before testing it.

### Use a computed column in a later step

As in SQL, a later step can read a computed column only from a subquery. Name the calculation in `select`, then start the next query from the result. Spread the row to keep its other columns, like `SELECT *, amount * 1.2 AS total`. Here `total` includes tax, and `id` is still available:

```ts
const taxed = Query.from(Orders).select((o) => ({ ...o, total: mul(o.amount, 1.2) }));

const largeTotals = Query.from(taxed)
  .where((o) => gt(o.total, 100))
  .select((o) => ({ id: o.id, total: o.total }));
```

The database runs both as one query, and a function called in the subquery runs once for each distinct input. If you name a computed column after an existing one, it replaces that column.

### unnest

One trace can contain several findings. To filter each finding by severity and still know which trace it came from, use `unnest`. Give the elements of a `Schema.Array` one new column name, here `failure`:

```ts
const serious = Query.from(Suspicious)
  .unnest((t) => ({ failure: t.findings.failures }))
  .where((t) => gt(t.failure.severity, 0.5))
  .select((t) => ({ traceId: t.traceId, quote: t.failure.evidence }));
```

Each element produces a row with the original columns and the element, including its nested fields and schema. An empty array produces no rows. Two identical findings produce two rows before filtering. See [TraceMining](../../examples/trace-mining/src/TraceMining.ts) for `Suspicious`.

Chaining `unnest` on two independent arrays pairs every element of the first with every element of the second. For example, two findings and three tags give six rows, not one tag per finding.

### orderBy and limit

Use `orderBy` with `limit` to keep the largest orders. The amount decides which orders qualify, and the ID breaks ties when two customers spend the same amount:

```ts
const largest = Query.from(Orders)
  .orderBy((o) => [desc(o.amount), asc(o.id)])
  .limit(20)
  .select((o) => o);
```

The ordering determines membership, not presentation. When a new order enters a full top 20, an outbox removes the displaced order and inserts the newcomer. Sort the rows in your application if you want to display them largest first.

Use non-null string, number or `bigint` keys. TypeScript rejects a key that can be either a string or a `bigint`. The full key must be unique across the input, even below the cutoff. Include a stable tie-breaker so replay produces the same winners. The limit must be a non-negative safe integer.

### select

Use `select` to replace each row with the columns you return, or return a struct column to select its fields. Selecting `region` alone would give one row per customer. Add `.distinct()` to get one row per region instead:

```ts
const regions = Query.from(Customers)
  .select((c) => ({ region: c.region }))
  .distinct();
```

### groupBy and aggregate

To compare customers, use `groupBy` to put each customer's orders together and `aggregate` to count and total them. Each result row contains both the grouping key and the metrics. Customers without orders don't form a group, so an empty inbox gives no rows.

```ts
const spend = Query.from(Orders)
  .groupBy((o) => ({ customerId: o.customerId }))
  .aggregate((o) => ({ orders: count(), total: sum(o.amount), largest: max(o.amount) }));

type Spend = typeof spend.schema.Type;
// { readonly customerId: string; readonly orders: number;
//   readonly total: number | null; readonly largest: number | null }
```

To summarize all orders together, use `aggregate` alone. This always returns one row. With no orders, `orders` and `customers` are both zero, but `average` is `null` because there's no amount to average.

```ts
const overall = Query.from(Orders).aggregate((o) => ({
  orders: count(),
  customers: count(distinct(o.customerId)),
  average: avg(o.amount),
}));
```

When a function needs all of a customer's orders together, use `arrayAgg` to collect the rows into one typed array per customer:

```ts
const histories = Query.from(Orders)
  .groupBy((o) => ({ customerId: o.customerId }))
  .aggregate((o) => ({ orders: arrayAgg(o) }));
```

`arrayAgg(o)` collects the input row from `Query.from`, while `arrayAgg(o.amount)` collects one field. To collect a different shape, `select` it first and start a query from that result. You can pass the array to a function or use `unnest` to recover its elements with their original schema.

Equal groups produce the same array order regardless of arrival order, so they can share a function call. Treat that order as opaque. Sort inside the function if you need a business order. A change to the group can require a new call with the entire array. [Product reviews](../product-reviews.md) filters potential matches before collecting them.

### Joins

Use `join` when you need columns from both sides. For example, each order has a customer ID, but the customer's name lives in `Customers`. `join` produces one row for each matching pair. Select the fields you want from `left` and `right`:

```ts
const named = Query.from(Orders)
  .join(Customers, (order, customer) => eq(order.customerId, customer.id))
  .select((r) => ({ orderId: r.left.id, name: r.right.name, amount: r.left.amount }));
```

If an order arrives before its customer record, `join` leaves it out. Use `leftJoin` to keep it. Both sides retain their schemas under `left` and `right`, but `leftJoin` makes every right column nullable to allow for missing matches.

If you only need to know whether a match exists, use `whereExists` for at least one match or `whereNotExists` for none. Both keep only the left columns and never multiply a left row by its number of matches. For example, find customers who haven't ordered:

```ts
const quiet = Query.from(Customers)
  .whereNotExists(Orders, (customer, order) => eq(customer.id, order.customerId))
  .select((c) => ({ id: c.id }));
```

The right side accepts the same inputs as `Query.from`. `crossJoin` takes only that input and pairs every left row with every right row, keeping both schemas under `left` and `right`.

### distinctOn

To keep each customer's most recent order, use `distinctOn`. Like SQL's `DISTINCT ON`, it groups rows by its first argument and keeps the first row of each group in the order you give. Here `desc` puts the largest `at` first for each `customerId`:

```ts
const lastOrder = Query.from(Orders)
  .distinctOn(
    (o) => o.customerId,
    (o) => [desc(o.at)],
  )
  .select((o) => ({ customerId: o.customerId, at: o.at }));
```

Use a string, number or boolean as the group key. The order takes the same list of `asc` and `desc` columns as `orderBy`, and together they must be unique within each group. Don't mix numbers and `bigint` in one column: `1` and `1n` can't be ranked, so evaluation fails. If two orders from one customer can have the same timestamp, add the order's `id` to the list to break the tie. Even a tie between rows that `distinctOn` would drop fails evaluation.

Filter after `distinctOn` when the latest event can be a deletion. Filtering first would bring back an earlier version. See [Changing results](../changes.md) for a cancellation that removes a booking from a review queue.

### Running windows

To see how much a customer had spent at the time of each order, keep the individual rows and add a running total. `partitionBy` starts a separate total for each customer. `orderBy` determines which orders count toward each total:

```ts
const running = Query.from(Orders).select((o) => ({
  id: o.id,
  spent: sum(o.amount).over({ orderBy: o.at, partitionBy: o.customerId }),
}));
```

If one customer spends 30 and then 20, the two orders have `spent` values of 30 and 50 respectively. The window orders the calculation, not the output.

Call `.over` on any aggregate to include rows from the first through the current row. `orderBy` takes a number or `bigint` expression, unique within each partition. If two rows in a partition tie, evaluation fails. A windowed `arrayAgg` follows this explicit order. With `distinct`, it keeps the first occurrence of each value.

A window reads every row, even inside a `caseWhen` branch or `coalesce` fallback that no row needs. Its ties still fail evaluation, and any function you call inside `.over(...)` or the aggregate still runs and costs money. To leave rows out of a window, remove them with `where` first.

If you want to match orders using a running total, compute `spent` before the join. Otherwise, an order that matches several rows could count toward the total several times. Start the join with `Query.from(running)` and refer to `spent` like any other column. Tractorbeam rejects `.over(...)` inside a join condition when you build the query.

### Outputs

Pass a finished query to `pipeline.evaluate` for a finite evaluation, to a [View](view.md) for a continuously readable result, or to an [Outbox](outbox.md) for continuous delivery. You can reuse one query for all three.

### Queries over queries

Once you've counted orders in `spend`, you can filter on that count just like any other column. Pass the finished query to `Query.from`. You don't need to run `spend` first or store its rows:

```ts
const bigSpenders = Query.from(spend)
  .where((s) => gt(s.orders, 10))
  .select((s) => ({ customerId: s.customerId }));
```

## Scalar operators

Import these from `@tractorbeam/pipelines`. This is the complete set.

| Operator | Result |
| --- | --- |
| `eq(a, b)` | `a` equals `b`. Both are strings, numbers or booleans. |
| `gt(a, b)`, `lt(a, b)`, `lte(a, b)` | Numeric comparison. |
| `and(a, ...rest)` | All arguments are true. |
| `or(a, ...rest)` | At least one argument is true. |
| `inArray(a, [b, c])` | `a` equals one of the literals, like `IN`. An empty list has no match. |
| `isNotNull(a)` | `a` is not `null`. |
| `isNull(a)` | `a` is `null`. |
| `isSome(a)` | The `Option` contains a value. |
| `isSuccess(a)` | The `Result` is a success. |
| `isFailure(a)` | The `Result` is a failure. |
| `add`, `sub`, `mul` | Arithmetic on numbers. |
| `div(a, b)` | `a` divided by `b`, or `null` when `b` is zero. |
| `greatest(a, b)` | The larger number. |
| `ceil(a)` | Rounds up. |
| `cosineSimilarity(a, b)` | Cosine of the angle between two numeric vectors. |
| `coalesce(a, fallback)` | A nullable number, with a numeric fallback for `null`. |
| `caseWhen(test, a).else(b)` | `a` if `test` is true, otherwise `b`, like `CASE WHEN`. |

`and` and `or` check their arguments from left to right and wait for a function call to answer before requesting a later one. Put the cheap check first: in `and(Cheap.call(r.id), Expensive.call(r.id))`, a row that fails the cheap check never pays for the expensive one.

A call that finishes without a value, because it is `Failed` or `Indeterminate`, is neither true nor false. `or` still keeps the row if another argument is true. A `where` or join condition using `and` drops the row without requesting later arguments.

The second argument of a comparison or arithmetic operator can be a literal or an expression. A [Fn](fn.md) call is also an expression.

Each branch of `caseWhen` is a string, number, boolean or `null`, either a literal or an expression. A row requests only the function calls in the branch it takes. Nest another `caseWhen` in `else` for more cases:

```ts
const sizes = Query.from(Orders).select((o) => ({
  id: o.id,
  size: caseWhen(gt(o.amount, 100), "large").else(
    caseWhen(gt(o.amount, 20), "medium").else("small"),
  ),
}));
// size: "large" | "medium" | "small"
```

Division by zero returns `null`, as it does in SQLite. If a row can have zero units, decide what price to show for that row. `Query.div(r.amount, r.units)` leaves the price empty. `Query.coalesce(Query.div(r.amount, r.units), 0)` returns zero instead. For an amount of 7 and two units, both return 3.5. The result type includes `null` even when you know the divisor is never zero, so use `coalesce` before passing the quotient to an operator that needs a number.

Evaluation also fails if `add`, `sub`, `mul` or `div` produces a non-finite number, or if the running total in `sum` or `avg` overflows.

`cosineSimilarity` takes two array expressions. Both vectors must have the same length, finite components and nonzero magnitude. Invalid vectors fail evaluation. Parallel vectors score 1, perpendicular vectors score 0 and opposite vectors score −1, subject to floating-point rounding. Use `gt(cosineSimilarity(a.vector, b.vector), 0.88)` in a join to keep pairs above a threshold.

## Aggregates

Decide what you want to count. If one customer places several orders, `count()` counts every order while `count(distinct(o.customerId))` counts that customer once.

| Aggregate | Result |
| --- | --- |
| `count()` | Number of rows. |
| `count(column)` | Number of non-null values. |
| `count(distinct(column))` | Number of distinct non-null values. |
| `arrayAgg(value)` | Array including duplicates and nulls, or `[]` for no input. `arrayAgg(distinct(value))` keeps one copy of each value, including `null`. |
| `sum`, `min`, `max`, `avg` | Number, or `null` when there is no value. Each also accepts `distinct(column)`. |

## Changes

Outbox deliveries and subscriptions describe changes with `Query.Change`, one per row occurrence. Use `Query.Change(schema)` for the Effect schema or `Query.Change<A>` for the TypeScript type:

```ts
const LargeOrderChange = Query.Change(large.schema);
type LargeOrderChange = Query.Change<LargeOrder>;
// | { readonly _tag: "Insert"; readonly row: LargeOrder }
// | { readonly _tag: "Remove"; readonly row: LargeOrder }
```

If you have two copies of a row and receive one `Remove`, keep the other copy. A replacement is a `Remove` of the old row and an `Insert` of the new one in the same batch.
