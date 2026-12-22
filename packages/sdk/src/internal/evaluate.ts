import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  Change,
  Plan,
  type Fields,
  type Query,
  type AggregateNode,
  type Node,
  type RelationPlan,
} from "./query.ts";
import { encode, hasPath, readPath } from "./value.ts";

export const pending = Symbol("pending");

// Registration needs possible dependencies even for branches with no rows.
// Only the evaluator knows which calls a particular input actually demands.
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

function accumulator(aggregate: AggregateNode) {
  const seen = aggregate.distinct ? new Set<string>() : undefined;

  // Window prefixes follow the explicit window order. Each row keeps its own snapshot.
  if (aggregate.op === "arrayAgg") {
    let prefix: unknown[] = [];

    return (value: unknown) => {
      if (seen) {
        const key = encode(value);

        if (seen.has(key)) {
          return prefix;
        }

        seen.add(key);
      }

      prefix = [...prefix, value];
      return prefix;
    };
  }

  let count = 0;
  let total = 0;

  return (value: unknown) => {
    const key = seen && encode(value);

    if (value != null && !(key !== undefined && seen?.has(key))) {
      if (key !== undefined) {
        seen?.add(key);
      }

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
  source: Query<Fields> | RelationPlan,
  sources: ReadonlyMap<string, readonly unknown[]>,
  lookup: (name: string, value: unknown) => unknown,
  memoKey?: (name: string, value: unknown) => string,
  suspended?: () => boolean,
): unknown[] {
  const query = Plan in source ? source[Plan] : source;
  const input = sources.get(query.from);

  if (!input) {
    throw new Error(`Unknown input: ${query.from}`);
  }

  const windows = new Map<Node, Map<unknown, unknown>>();
  // A similarity join compares each input vector with many other rows.
  const vectors = new WeakMap<readonly number[], ReturnType<typeof scaleVector>>();

  function scaled(vector: readonly number[]) {
    const cached = vectors.get(vector);

    if (cached) {
      return cached;
    }

    const result = scaleVector(vector);
    vectors.set(vector, result);
    return result;
  }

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
      return arg === pending ? pending : memoKey(node.memoKey, arg);
    }

    if ("call" in node) {
      const arg = read(node.argument, row, original);
      return arg === pending ? pending : lookup(node.call, arg);
    }

    if ("window" in node) {
      let results = windows.get(node);

      if (!results) {
        results = new Map();

        const ordered = rows.map((item) => ({
          row: item.row,
          key: node.partitionBy ? read(node.partitionBy, item.row, item.original) : null,
          order: read(node.orderBy, item.row, item.original),
          value: read(node.window.value, item.row, item.original),
        }));

        const groups = new Map<string, ReturnType<typeof accumulator>>();

        if (suspended?.()) {
          return pending;
        }

        const positions = new Set<string>();

        const ready = ordered.filter(
          (e) => e.key !== pending && e.order !== pending && e.value !== pending,
        );

        ready.sort((a, b) => {
          if (a.order === b.order) {
            return 0;
          }

          return (a.order as number | bigint) < (b.order as number | bigint) ? -1 : 1;
        });

        for (const event of ready) {
          const id = encode([event.key, event.order]);

          if (positions.has(id)) {
            throw new Error("Window needs a unique order per partition");
          }

          positions.add(id);

          const key = encode(event.key);
          const advance = groups.get(key) ?? accumulator(node.window);
          groups.set(key, advance);
          results.set(event.row, advance(event.value));
        }

        windows.set(node, results);
      }

      return results.has(row) ? results.get(row) : pending;
    }

    if (node.op === "when" || node.op === "coalesce") {
      const first = read(node.args[0]!, row, original);

      if (first === pending) {
        return pending;
      }

      if (node.op === "coalesce") {
        return first ?? read(node.args[1]!, row, original);
      }

      return read(node.args[first === true ? 1 : 2]!, row, original);
    }

    if (node.op === "and" || node.op === "or") {
      const identity = node.op === "and";

      for (const arg of node.args) {
        const value = read(arg, row, original);

        if (value !== identity) {
          return value;
        }
      }

      return identity;
    }

    const args = node.args.map((a) => read(a, row, original));

    if (args.includes(pending)) {
      return pending;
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
        if (b === 0) {
          throw new RangeError("Division by zero");
        }

        return finite(node.op, a / b);
      case "greatest":
        return Math.max(a, b);
      case "ceil":
        return Math.ceil(a);
      case "cosineSimilarity": {
        const left = scaled(args[0] as number[]);
        const right = scaled(args[1] as number[]);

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

  let rows = input.map((row) => ({ row, original: row }));

  for (const step of [...query.steps, { select: query.select }]) {
    // Never request finite work on a partial aggregate or unmatched outer row.
    if (suspended?.()) {
      return [];
    }

    windows.clear();

    if ("where" in step) {
      rows = rows.filter(({ row, original }) => read(step.where, row, original) === true);
    } else if ("unnest" in step) {
      rows = rows.flatMap((item) => {
        const values = read(step.unnest, item.row, item.original);

        if (values === pending) {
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
      const positions = new Set<string>();
      const ranked = [];

      for (const item of rows) {
        const keys = step.orderBy.map(({ node }) => read(node, item.row, item.original));

        if (keys.includes(pending)) {
          continue;
        }

        const position = encode(keys);

        if (positions.has(position)) {
          throw new Error("orderBy needs a unique order");
        }

        positions.add(position);
        ranked.push({ item, keys: keys as (number | bigint | string)[] });
      }

      ranked.sort((a, b) => {
        for (const [i, key] of step.orderBy.entries()) {
          const left = a.keys[i]!;
          const right = b.keys[i]!;

          if (typeof left !== typeof right) {
            throw new TypeError("orderBy needs comparable values for each key");
          }

          if (left !== right) {
            return (left < right ? -1 : 1) * (key.direction === "asc" ? 1 : -1);
          }
        }

        return 0;
      });

      rows = ranked.slice(0, step.limit).map(({ item }) => item);
    } else if ("distinct" in step) {
      rows = [...new Map(rows.map((item) => [encode(item.row), item])).values()];
    } else if ("join" in step) {
      const right = evaluate(step.right, sources, lookup, memoKey, suspended);

      if (suspended?.()) {
        return [];
      }

      const empty = Rec.map(step.right.select, () => null);

      rows = rows.flatMap((item) => {
        const matches = [];

        for (const other of right) {
          const row = { left: item.row, right: other };

          if (read(step.on, row, row) === true) {
            // A left join's columns are nullable, not optional.
            const joined =
              step.join === "left"
                ? { ...row, right: Rec.map(empty, (_, key) => readPath(other, [key]) ?? null) }
                : row;

            matches.push({ row: joined, original: joined });
          }
        }

        if (step.join === "semi" || step.join === "anti") {
          return matches.length > 0 === (step.join === "semi") ? [item] : [];
        }

        if (step.join === "left" && !matches.length) {
          const row = { left: item.row, right: empty };
          return [{ row, original: row }];
        }

        return matches;
      });
    } else if ("groupBy" in step) {
      const aggregates = Object.entries(step.aggregate);
      const groups = new Map<string, { key: Record<string, unknown>; members: unknown[][] }>();

      // The empty global group has an identity even when no input survived.
      if (!Object.keys(step.groupBy).length) {
        groups.set(encode({}), { key: {}, members: [] });
      }

      for (const { row, original } of rows) {
        const key = Object.fromEntries(project(step.groupBy, { row, original }));

        const values = aggregates.map(([, aggregate]) => read(aggregate.value, row, original));

        if (Object.values(key).includes(pending) || values.includes(pending)) {
          continue;
        }

        const id = encode(key);
        const group = groups.get(id) ?? { key, members: [] };
        group.members.push(values);
        groups.set(id, group);
      }

      rows = Array.from(groups.values(), ({ key, members }) => {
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
    } else if ("latestBy" in step) {
      const latest = new Map<string, { order: number | bigint; item: (typeof rows)[number] }>();
      const seen = new Set<string>();

      for (const item of rows) {
        const key = read(step.latestBy, item.row, item.original);
        const order = read(step.orderBy, item.row, item.original);

        if (key === pending || order === pending) {
          continue;
        }

        if (typeof order !== "number" && typeof order !== "bigint") {
          throw new TypeError("Invalid order");
        }

        const group = encode(key);
        const position = encode([key, order]);

        if (seen.has(position)) {
          throw new Error("latestBy needs a unique order");
        }

        seen.add(position);
        const prior = latest.get(group);

        if (!prior || order > prior.order) {
          latest.set(group, { order, item });
        }
      }

      rows = [...latest.values()].map(({ item }) => item);
    } else {
      const fields = "extend" in step ? step.extend : step.select;

      rows = rows.flatMap((item) => {
        const values = project(fields, item);

        if (values.some(([, v]) => v === pending)) {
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

const RowChange = Change(Schema.Unknown);

// Match occurrences by value, not object identity. Replacing one copy of a
// duplicated row removes just that copy, even after a storage round trip.
export function difference(next: readonly unknown[], previous: readonly unknown[]) {
  const remaining = new Map<string, unknown[]>();
  const inserts: Change<unknown>[] = [];

  for (const row of previous) {
    const key = encode(row);
    const copies = remaining.get(key) ?? [];
    copies.push(row);
    remaining.set(key, copies);
  }

  for (const row of next) {
    const copies = remaining.get(encode(row));

    if (copies?.length) {
      copies.pop();
    } else {
      inserts.push(RowChange.cases.Insert.make({ row }));
    }
  }

  const removes = [...remaining.values()].flatMap((copies) =>
    copies.map((row) => RowChange.cases.Remove.make({ row })),
  );

  return [...removes, ...inserts];
}
