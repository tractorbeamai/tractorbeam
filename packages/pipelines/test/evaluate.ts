import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";

import {
  expressions,
  Plan,
  windowParts,
  windowsIn,
  type Fields,
  type Query,
  type AggregateNode,
  type Node,
} from "../src/internal/query/query.ts";
import { encode, readPath } from "../src/internal/query/value.ts";

// Why a call has no value: it may still answer, or it finished without one.
export const pending = Symbol("pending");
export const unavailable = Symbol("unavailable");
const withheld = (value: unknown) => value === pending || value === unavailable;

// An expression has no value while an operand has none. One operand that will
// never have a value settles it, whatever the others are waiting for.
function missing(values: readonly unknown[]) {
  return values.includes(unavailable) ? unavailable : values.find(withheld);
}

// Whether this is the first value equal to it that the set has seen.
function add(seen: MutableHashSet.MutableHashSet<unknown>, value: unknown) {
  if (MutableHashSet.has(seen, value)) {
    return false;
  }

  MutableHashSet.add(seen, value);
  return true;
}

// The value under a key, made on the key's first use.
function getOrMake<V>(map: MutableHashMap.MutableHashMap<unknown, V>, key: unknown, make: () => V) {
  const found = MutableHashMap.get(map, key);

  if (Option.isSome(found)) {
    return found.value;
  }

  const value = make();
  MutableHashMap.set(map, key, value);
  return value;
}

function accumulator(aggregate: AggregateNode) {
  const seen = aggregate.distinct ? MutableHashSet.empty<unknown>() : undefined;

  // Window prefixes follow the explicit window order. Each row keeps its own snapshot.
  if (aggregate.op === "arrayAgg") {
    let prefix: unknown[] = [];

    return (value: unknown) => {
      if (!seen || add(seen, value)) {
        prefix = [...prefix, value];
      }

      return prefix;
    };
  }

  let count = 0;
  let total = 0;

  return (value: unknown) => {
    if (value != null && (!seen || add(seen, value))) {
      const n = value as number;

      if (aggregate.op === "min") {
        total = count ? Math.min(total, n) : n;
      } else if (aggregate.op === "max") {
        total = count ? Math.max(total, n) : n;
      } else if (aggregate.op !== "count") {
        total = finite(aggregate.op, total + n);
      }

      count++;
    }

    if (aggregate.op === "count") {
      return count;
    }

    if (!count) {
      return null;
    }

    return aggregate.op === "avg" ? total / count : total;
  };
}

function finite(op: string, value: number) {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${op} must produce a finite number`);
  }

  return value;
}

type Order = readonly (number | bigint | string)[];

// Every operator that ranks rows needs a total order, so replay and arrival
// order can't change the result.
function rank<T extends { readonly order: Order }>(
  operator: string,
  rows: readonly T[],
  descending: readonly boolean[] = [],
) {
  const compare = (a: Order, b: Order) => {
    for (const [i, left] of a.entries()) {
      const right = b[i]!;

      if (typeof left !== typeof right) {
        throw new TypeError(`${operator} needs comparable values for each key`);
      }

      if (left !== right) {
        return left < right === (descending[i] ?? false) ? 1 : -1;
      }
    }

    return 0;
  };

  const ranked = rows.toSorted((a, b) => compare(a.order, b.order));

  if (ranked.some((row, i) => i > 0 && compare(ranked[i - 1]!.order, row.order) === 0)) {
    throw new Error(`${operator} needs a unique order`);
  }

  return ranked;
}

// Scale before multiplying so even extreme finite vectors have a usable norm.
function scaleVector(vector: readonly number[]) {
  const scale = vector.reduce((max, n) => Math.max(max, Math.abs(n)), 0);

  if (!scale || !Number.isFinite(scale)) {
    throw new RangeError("cosineSimilarity needs finite nonzero vectors");
  }

  const values = vector.map((n) => n / scale);
  return { values, squared: values.reduce((sum, n) => sum + n * n, 0) };
}

// Evaluate a snapshot. A missing outcome withholds the row, while a null field
// remains ordinary data. Looking up a call never invokes the handler.
export function evaluate(
  source: Query<Fields> | Plan,
  sources: ReadonlyMap<string, readonly unknown[]>,
  lookup: (name: string, value: unknown) => unknown,
  memoKey?: (name: string, value: unknown) => string,
): unknown[] {
  const query = Plan in source ? source[Plan] : source;
  const input = sources.get(query.from);

  if (!input) {
    throw new Error(`Unknown input: ${query.from}`);
  }

  const windows = new Map<Node, Map<unknown, unknown>>();

  function read(node: Node, row: unknown, original: unknown): unknown {
    if ("path" in node) {
      return node.path.length === 0 ? original : readPath(row, node.path);
    }

    if ("literal" in node) {
      return node.literal;
    }

    if ("memoKey" in node) {
      if (!memoKey) {
        throw new Error("Memo keys require a pipeline");
      }

      const arg = read(node.argument, row, original);
      return withheld(arg) ? arg : memoKey(node.memoKey, arg);
    }

    if ("call" in node) {
      const arg = read(node.argument, row, original);
      return withheld(arg) ? arg : lookup(node.call, arg);
    }

    if ("window" in node) {
      return windows.get(node)!.get(row);
    }

    if (node.op === "when" || node.op === "coalesce") {
      const first = read(node.args[0]!, row, original);

      if (withheld(first)) {
        return first;
      }

      if (node.op === "coalesce") {
        return first ?? read(node.args[1]!, row, original);
      }

      return read(node.args[first === true ? 1 : 2]!, row, original);
    }

    if (node.op === "and" || node.op === "or") {
      const identity = node.op === "and";
      let result: unknown = identity;

      // Stop at a pending call, so a cheap check can still rule out a later
      // expensive one. Once a call has no value, the other arguments decide.
      for (const arg of node.args) {
        const value = read(arg, row, original);

        if (value === unavailable) {
          result = unavailable;
        } else if (value !== identity) {
          return value;
        }
      }

      return result;
    }

    const args = node.args.map((a) => read(a, row, original));

    const reason = missing(args);

    if (reason) {
      return reason;
    }

    if (node.op === "object") {
      return Object.fromEntries(node.keys.map((key, index) => [key, args[index]]));
    }

    const [a, b] = args as [number, number];

    switch (node.op) {
      case "eq":
        return a === b;
      case "gt":
        return a > b;
      case "lt":
        return a < b;
      case "lte":
        return a <= b;
      case "add":
        return finite(node.op, a + b);
      case "sub":
        return finite(node.op, a - b);
      case "mul":
        return finite(node.op, a * b);
      case "div":
        return b === 0 ? null : finite(node.op, a / b);
      case "greatest":
        return Math.max(a, b);
      case "ceil":
        return Math.ceil(a);
      case "cosineSimilarity": {
        const left = scaleVector(args[0] as number[]);
        const right = scaleVector(args[1] as number[]);

        if (left.values.length !== right.values.length) {
          throw new RangeError("cosineSimilarity needs vectors of equal length");
        }

        let dot = 0;

        for (let i = 0; i < left.values.length; i++) {
          dot += left.values[i]! * right.values[i]!;
        }

        return dot / Math.sqrt(left.squared * right.squared);
      }
      case "isNotNull":
        return a != null;
      case "isNull":
        return a === null;
      case "isSome":
        return Option.isOption(args[0]) && Option.isSome(args[0]);
      case "isSuccess":
        return Result.isResult(args[0]) && Result.isSuccess(args[0]);
      case "isFailure":
        return Result.isResult(args[0]) && Result.isFailure(args[0]);
    }
  }

  // An absent optional field stays absent under its new name.
  const project = (
    fields: Readonly<Record<string, Node>>,
    { row, original }: { row: unknown; original: unknown },
  ) =>
    Object.entries(fields)
      .filter(([, node]) => !("path" in node) || hasPath(row, node.path))
      .map(([name, node]) => [name, read(node, row, original)] as const);

  // A condition needs every conjunct to be true, so nothing after the first
  // one that isn't can matter. Don't request those calls.
  function holds(node: Node, row: unknown, original: unknown): boolean {
    return "op" in node && node.op === "and"
      ? node.args.every((arg) => holds(arg, row, original))
      : read(node, row, original) === true;
  }

  let rows = input.map((row) => ({ row, original: row }));

  for (const step of [...query.steps, { select: query.select }]) {
    for (const node of new Set(expressions(step).flatMap(windowsIn))) {
      const results = new Map<unknown, unknown>();

      const ready = rows.flatMap(({ row, original }) => {
        const parts = windowParts(node).map((part) => read(part, row, original));
        const reason = missing(parts);

        if (reason) {
          results.set(row, reason);
          return [];
        }

        const [key, order, value] = parts;
        return [{ row, key, order: [order] as Order, value }];
      });

      for (const partition of Map.groupBy(ready, ({ key }) => encode(key)).values()) {
        const advance = accumulator(node.window);

        for (const event of rank("over", partition)) {
          results.set(event.row, advance(event.value));
        }
      }

      windows.set(node, results);
    }

    if ("where" in step) {
      rows = rows.filter(({ row, original }) => holds(step.where, row, original));
    } else if ("unnest" in step) {
      rows = rows.flatMap((item) => {
        const values = read(step.unnest, item.row, item.original);

        if (withheld(values)) {
          return [];
        }

        if (!Array.isArray(values)) {
          throw new TypeError("unnest needs an array");
        }

        return values.map((value: unknown) => ({
          ...item,
          row: { ...(item.row as object), [step.as]: value },
        }));
      });
    } else if ("limit" in step) {
      const candidates = rows.flatMap((item) => {
        const order = step.orderBy.map(({ node }) => read(node, item.row, item.original));
        return missing(order) ? [] : [{ item, order: order as Order[number][] }];
      });

      const descending = step.orderBy.map(({ direction }) => direction === "desc");
      const ranked = rank("orderBy", candidates, descending);
      rows = ranked.slice(0, step.limit).map(({ item }) => item);
    } else if ("distinct" in step) {
      const seen = MutableHashSet.empty<unknown>();
      rows = rows.filter(({ row }) => add(seen, row));
    } else if ("join" in step) {
      const right = evaluate(step.right, sources, lookup, memoKey);

      const empty = Rec.map(step.right.select, () => null);

      rows = rows.flatMap((item) => {
        const matches = [];

        for (const other of right) {
          const row = { left: item.row, right: other };

          if (holds(step.on, row, row)) {
            // A left join's columns are nullable, not optional.
            const joined =
              step.join === "left"
                ? { ...row, right: Rec.map(empty, (_, key) => readPath(other, [key]) ?? null) }
                : row;

            matches.push({ row: joined, original: joined });
          }
        }

        if (step.join === "exists" || step.join === "notExists") {
          return matches.length > 0 === (step.join === "exists") ? [item] : [];
        }

        if (step.join === "left" && !matches.length) {
          const row = { left: item.row, right: empty };
          return [{ row, original: row }];
        }

        return matches;
      });
    } else if ("groupBy" in step) {
      const aggregates = Object.entries(step.aggregate);
      type Group = { key: Record<string, unknown>; members: unknown[][] };
      const groups = MutableHashMap.empty<unknown, Group>();

      // The empty global group has an identity even when no input survived.
      if (!Object.keys(step.groupBy).length) {
        MutableHashMap.set(groups, {}, { key: {}, members: [] });
      }

      for (const { row, original } of rows) {
        const key = Object.fromEntries(project(step.groupBy, { row, original }));

        const values = aggregates.map(([, aggregate]) => read(aggregate.value, row, original));

        if (missing([...Object.values(key), ...values])) {
          continue;
        }

        getOrMake(groups, key, () => ({ key, members: [] })).members.push(values);
      }

      rows = Array.from(MutableHashMap.values(groups), ({ key, members }) => {
        const result = Object.fromEntries(
          aggregates.map(([name, aggregate], i) => {
            if (aggregate.op === "arrayAgg") {
              // A group's traversal order must not affect downstream memo keys.
              const entries = members.map((m) => [encode(m[i]), m[i]] as const);
              entries.sort(([a], [b]) => Order.String(a, b));

              const values = aggregate.distinct
                ? [...new Map(entries).values()]
                : entries.map(([, v]) => v);

              return [name, values];
            }

            const advance = accumulator(aggregate);
            let value = advance(null);

            for (const member of members) {
              value = advance(member[i]);
            }

            return [name, value];
          }),
        );

        const row = { ...key, ...result };
        return { row, original: row };
      });
    } else if ("distinctOn" in step) {
      const candidates = rows.flatMap((item) => {
        const key = read(step.distinctOn, item.row, item.original);
        const order = step.orderBy.map(({ node }) => read(node, item.row, item.original));
        return missing([key, ...order]) ? [] : [{ item, key, order: order as Order[number][] }];
      });

      const descending = step.orderBy.map(({ direction }) => direction === "desc");

      rows = Array.from(
        Map.groupBy(candidates, ({ key }) => encode(key)).values(),
        (group) => rank("distinctOn", group, descending)[0]!.item,
      );
    } else {
      const fields = "extend" in step ? step.extend : step.select;

      rows = rows.flatMap((item) => {
        const values = project(fields, item);

        if (values.some(([, v]) => withheld(v))) {
          return [];
        }

        const result = Object.fromEntries(values);
        return "extend" in step
          ? [{ ...item, row: { ...(item.row as object), ...result } }]
          : [{ row: result, original: result }];
      });
    }
  }

  return rows.map(({ row }) => row);
}

function hasPath(input: unknown, path: readonly string[]) {
  const field = path.at(-1);
  return field === undefined || Reflect.has(readPath(input, path.slice(0, -1)) as object, field);
}
