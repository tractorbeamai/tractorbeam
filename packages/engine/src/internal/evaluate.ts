import { encode } from "@tractorbeam/sdk/internal/value";
import { Change, type Fields, type Node, type Query } from "@tractorbeam/sdk/Query";
import * as Schema from "effect/Schema";

export const pending = Symbol("pending");

// Evaluate a snapshot. A missing outcome withholds the row, while a null field
// remains ordinary data. Looking up a call never invokes the handler.
export function evaluate(
  query: Query<Fields>,
  input: readonly unknown[],
  lookup: (name: string, value: unknown) => unknown,
) {
  function read(node: Node, row: unknown, original: unknown): unknown {
    if ("path" in node) {
      return node.path.length === 0
        ? original
        : node.path.reduce<unknown>((v, k) => Reflect.get(v as object, k), row);
    }

    if ("literal" in node) {
      return node.literal;
    }

    if ("call" in node) {
      const arg = read(node.argument, row, original);
      return arg === pending ? pending : lookup(node.call, arg);
    }

    if (node.op === "and") {
      for (const arg of node.args) {
        const value = read(arg, row, original);

        if (value !== true) {
          return value;
        }
      }

      return true;
    }

    const args = node.args.map((a) => read(a, row, original));

    if (args.includes(pending)) {
      return pending;
    }

    const [a, b] = args;

    switch (node.op) {
      case "eq":
        return a === b;
      case "gt":
        return (a as number) > (b as number);
      case "isNotNull":
        return a != null;
    }
  }

  let rows = input.map((row) => ({ row, original: row }));

  for (const step of [...query.steps, { select: query.select }]) {
    if ("where" in step) {
      rows = rows.filter(({ row, original }) => read(step.where, row, original) === true);
    } else if ("groupBy" in step) {
      const keys = Object.entries(step.groupBy);
      const metrics = Object.entries(step.aggregate);
      const groups = new Map<string, { key: Record<string, unknown>; members: unknown[][] }>();

      // The empty global group has an identity even when no input survived.
      if (!keys.length) {
        groups.set(encode({}), { key: {}, members: [] });
      }

      for (const { row, original } of rows) {
        const key = Object.fromEntries(
          keys.map(([name, node]) => [name, read(node, row, original)]),
        );

        const values = metrics.map(([, metric]) =>
          metric.op === "count" ? 1 : read(metric.value, row, original),
        );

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
          metrics.map(([name, metric], i) => {
            if (metric.op === "count") {
              return [name, members.length];
            }

            if (metric.op === "countDistinct") {
              return [name, new Set(members.map((values) => encode(values[i]))).size];
            }

            const values = members.map((member) => member[i] as number);

            if (metric.op === "sum") {
              return [name, values.reduce((a, b) => a + b, 0)];
            }

            const compare = metric.op === "min" ? Math.min : Math.max;
            return [name, values.length ? values.reduce((a, b) => compare(a, b)) : null];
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
        const values = Object.entries(fields).map(
          ([k, n]) => [k, read(n, item.row, item.original)] as const,
        );

        if (values.some(([, v]) => v === pending)) {
          return [];
        }

        const result = Object.fromEntries(values);
        return [
          { ...item, row: "extend" in step ? { ...(item.row as object), ...result } : result },
        ];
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
