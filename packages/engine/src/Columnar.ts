/** Column types for planning, before choosing an Arrow layout. @stability unstable */
import type * as Pipeline from "@tractorbeam/sdk/Pipeline";
import { Plan } from "@tractorbeam/sdk/Query";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import type * as SchemaRepresentation from "effect/SchemaRepresentation";

type Fields = Readonly<Record<string, Column>>;
export type Column = { readonly nullable: boolean } & (
  | { readonly kind: "Null" | "Never" | "Boolean" | "Int64" | "Float64" | "Timestamp" }
  | { readonly kind: "Utf8"; readonly literal?: string }
  | { readonly kind: "List"; readonly item: Column }
  | { readonly kind: "Struct"; readonly fields: Fields }
  | { readonly kind: "Tagged"; readonly cases: Readonly<Record<string, Fields>> }
);

function union(members: readonly Column[], path: string): Column {
  const nullable = members.some((m) => m.nullable);
  const values = members.filter((m) => m.kind !== "Null" && m.kind !== "Never");

  if (values.length === 0) {
    return { kind: nullable ? "Null" : "Never", nullable };
  }

  if (values.length === 1) {
    return { ...values[0]!, nullable };
  }

  if (values.every((m) => m.kind === "Utf8")) {
    return { kind: "Utf8", nullable };
  }

  // The tag distinguishes an absent payload from a present payload containing null.
  const cases = new Map<string, Fields>();

  for (const member of values) {
    if (member.kind === "Tagged") {
      for (const [tag, fields] of Object.entries(member.cases)) {
        add(tag, fields);
      }
    } else if (member.kind === "Struct") {
      const { _tag, ...fields } = member.fields;

      if (_tag?.kind === "Utf8" && !_tag.nullable && _tag.literal !== undefined) {
        add(_tag.literal, fields);
        continue;
      }

      throw new TypeError(`${path}: expected a literal _tag`);
    } else {
      throw new TypeError(`${path}: unsupported untagged union`);
    }
  }

  function add(tag: string, fields: Fields) {
    if (cases.has(tag)) {
      throw new TypeError(`${path}: ambiguous tag ${tag}`);
    }

    cases.set(tag, fields);
  }

  return { kind: "Tagged", cases: Object.fromEntries(cases), nullable };
}

// Keep the codec: the structural type alone cannot enforce refinements or rebuild classes.
export function compile<S extends Schema.Top>(schema: S, name = "row") {
  const codec = Schema.toCodecIso(schema);
  const { representation, references } = Schema.toRepresentation(codec);
  const active = new Set<string>();

  function visit(node: SchemaRepresentation.Representation, path: string): Column {
    return Match.value(node).pipe(
      Match.withReturnType<Column>(),
      Match.tags({
        Reference: (rep) => {
          const target = references[rep.$ref];

          if (!target || active.has(rep.$ref)) {
            throw new TypeError(`${path}: unresolved or recursive reference ${rep.$ref}`);
          }

          active.add(rep.$ref);
          const column = visit(target, path);
          active.delete(rep.$ref);
          return column;
        },
        Null: () => ({ kind: "Null", nullable: true }),
        Never: () => ({ kind: "Never", nullable: false }),
        Boolean: () => ({ kind: "Boolean", nullable: false }),
        String: () => ({ kind: "Utf8", nullable: false }),
        Number: (rep) => ({
          kind: rep.checks.some((c) => c.representation?.id === "effect/schema/isInt")
            ? "Int64"
            : "Float64",
          nullable: false,
        }),
        Literal: (rep) => {
          switch (typeof rep.literal) {
            case "string":
              return { kind: "Utf8", literal: rep.literal, nullable: false };
            case "number":
              return { kind: "Float64", nullable: false };
            case "boolean":
              return { kind: "Boolean", nullable: false };
            default:
              throw new TypeError(`${path}: unsupported ${typeof rep.literal} literal`);
          }
        },
        Objects: (rep) => {
          if (rep.indexSignatures.length) {
            throw new TypeError(`${path}: open records need a map layout`);
          }

          const fields = rep.propertySignatures.map((p) => {
            if (typeof p.name !== "string" || p.isOptional) {
              throw new TypeError(`${path}.${String(p.name)}: expected a required string key`);
            }

            return [p.name, visit(p.type, `${path}.${p.name}`)] as const;
          });

          return { kind: "Struct", fields: Object.fromEntries(fields), nullable: false };
        },
        Arrays: (rep) => {
          if (rep.elements.length || rep.rest.length !== 1) {
            throw new TypeError(`${path}: unsupported tuple`);
          }

          return { kind: "List", item: visit(rep.rest[0]!, `${path}[]`), nullable: false };
        },
        Union: (rep) =>
          union(
            rep.types.map((member) => visit(member, path)),
            path,
          ),
        Declaration: (rep) => {
          if (rep.representation?.id === "effect/schema/DateTimeUtc") {
            return { kind: "Timestamp", nullable: false };
          }

          throw new TypeError(
            `${path}: unsupported declaration ${rep.representation?.id ?? "without id"}`,
          );
        },
      }),
      Match.orElse((rep) => {
        throw new TypeError(`${path}: unsupported column type ${rep._tag}`);
      }),
    );
  }

  return { column: visit(representation, name), codec };
}

export function catalog(plan: Pipeline.Plan) {
  const relations = new Map<string, ReturnType<typeof compile>>();
  const functions = new Map<string, ReturnType<typeof compile>>();
  const outboxes = new Map<string, ReturnType<typeof compile>>();

  for (const { id, schema } of plan.inboxes) {
    relations.set(id, compile(schema, id));
  }

  for (const fn of plan.functions) {
    functions.set(fn.id, compile(fn.output, fn.id));

    for (const { id, schema } of [fn.logicalCalls, fn.physicalCalls, fn.attempts]) {
      relations.set(id, compile(schema, id));
    }
  }

  for (const { id, query } of plan.views) {
    relations.set(id, compile(query[Plan], id));
  }

  for (const { id, query } of plan.outboxes) {
    outboxes.set(id, compile(query[Plan], id));
  }

  return { relations, functions, outboxes };
}
