import * as Effect from "effect/Effect";
import * as Graph from "effect/Graph";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import { EngineError } from "../engine.ts";
import * as LogicalCall from "../execution/logicalCall.ts";
import * as PhysicalCall from "../execution/physicalCall.ts";
import * as Fn from "../fn.ts";
import * as Outbox from "../outbox.ts";
import {
  calledFunctions,
  eq,
  type Expression,
  expression,
  from,
  inputs,
  lte,
  Plan,
  type Fields,
  type Query,
  type Lookup,
  type Source,
  type View,
  view,
} from "../query/query.ts";
import { type Requirement, resourcePhysicalCalls, usageTable } from "../scheduling/resource.ts";
import { relations, type Use } from "../storage/history.ts";
import type { Storage } from "../storage/storage.ts";
import { demand } from "./demand.ts";
import type * as Pipeline from "./pipeline.ts";

// A row for each use of one function by a query, as far as recorded answers show.
export type Uses = {
  readonly functionId: string;
  readonly view: View<Use>;
};

// A query with the logical calls it makes. A finite query settles each level before the next.
type Calling = {
  readonly view: View<unknown>;
  readonly levels: readonly (readonly Uses[])[];
};

// A query to keep current, and the outbox that delivers its changes, if any.
type Installed = Calling & { readonly outbox: string | undefined };

export type History = ReturnType<typeof history>;
export type PipelinePlan = Extract<
  ReturnType<typeof make>,
  { readonly _tag: "Success" }
>["success"];

const error = (cause: unknown) => Result.fail(EngineError.make({ cause }));

// Keeps a "/" inside a name from reading as a separator.
const escape = (part: string) => part.replaceAll("%", "%25").replaceAll("/", "%2F");

const At = Schema.Struct({ at: Schema.Int });

type Name = (kind: string, ...id: readonly string[]) => string;

function inbox(name: Name, { id, schema }: Pipeline.LogicalPlan["inboxes"][number]) {
  const fields = (schema as Schema.Struct<Fields>).fields;
  // Keep the inbox's own names even when an event contains our bookkeeping fields.
  const names = new Set(Object.keys(fields).map((key) => key.toLowerCase()));
  let prefix = "tb_";

  while (["since", "index", "key"].some((name) => names.has(prefix + name))) {
    prefix += "_";
  }

  const position = `${prefix}since`;
  const offset = `${prefix}index`;
  const inputKey = `${prefix}key`;

  const row = Schema.Struct({
    ...Rec.map(fields, Schema.toType),
    [position]: Schema.Int,
    [offset]: Schema.Int,
    // Null for an inbox without keys.
    [inputKey]: Schema.NullOr(Schema.String),
  });

  const events = {
    kind: "table" as const,
    id: name("inbox", id),
    schema: row,
    key: [position, offset],
    unique: inputKey,
  };

  const event = Rec.map(fields, (field, key) => expression(field, { path: [key] }));

  return {
    table: events,
    keys: { id: events.id, key: inputKey, position },
    row: (since: number, index: number, key: string | undefined, value: unknown) => ({
      ...(value as object),
      [position]: since,
      [offset]: index,
      [inputKey]: key ?? null,
    }),
    all: from(events).select(() => event),
    // The rows that the inserts through a position added.
    through: (through: number) => {
      const last = { id: "last", schema: At, values: [{ at: through }] };

      return view(
        "through",
        from(events)
          .whereExists(last, (row, { at }) =>
            lte((row as Record<string, Expression<number, string>>)[position]!, at),
          )
          .select(() => event),
      );
    },
  };
}

type Procedure = {
  id: string;
  input: Schema.Top;
  output: Schema.Top;
  error: Schema.Top;
  status: Schema.Top;
};

// JSON for values that stay in the SDK, as storage and queries see them.
function jsonOf<A>(schema: Schema.Schema<A>) {
  const codec = schema.pipe(Schema.toType, Schema.toCodecJson);
  return { encode: Schema.encodeUnknownEffect(codec), decode: Schema.decodeUnknownEffect(codec) };
}

// Only a single procedure's rows can use its codecs. Writes know the procedure;
// queries restrict the shared relations to it before decoding any results.
function history(
  { logicalCalls, physicalCalls, answers }: ReturnType<typeof relations>,
  outbox: boolean,
  { id, input, output, error, status }: Procedure,
) {
  const logical = { ...logicalCalls, schema: LogicalCall.LogicalCall(input, status) };
  const physical = { ...physicalCalls, schema: PhysicalCall.PhysicalCall({ output, error }) };

  return {
    id,
    outbox,
    logicalCalls: from(logical)
      .where(({ functionId }) => eq(functionId, id))
      .select((row) => row),
    physicalCalls: from(physical)
      .where(({ functionId }) => eq(functionId, id))
      .select((row) => row),
    answers: from({
      ...answers,
      schema: Schema.Struct({ ...answers.schema.fields, value: Schema.toType(output) }),
    })
      .where((answer) => eq(answer.functionId, id))
      .select(({ key, succeeded, value }) => ({ key, succeeded, value })),
    input: jsonOf(input),
    output: jsonOf(output),
    error: jsonOf(error),
  };
}

export type UsageSource = Pick<Requirement<never>, "name" | "usage" | "physicalCalls">;
export type Resources = ReadonlyMap<string, readonly UsageSource[]>;

// Inspection can run without the worker. Even a field with only null observations
// needs its declared numeric type to distinguish an unknown total from a label.
function usageCatalog(pipeline: string) {
  return {
    kind: "table" as const,
    id: `tb_usage/${escape(pipeline)}`,
    schema: Schema.Struct({
      functionId: Schema.String,
      name: Schema.String,
      fields: Schema.Array(Schema.String),
    }),
    key: ["functionId", "name"],
  };
}

function numeric(ast: SchemaAST.AST): boolean {
  return (
    SchemaAST.isNumber(ast) ||
    (SchemaAST.isLiteral(ast) && typeof ast.literal === "number") ||
    (SchemaAST.isUnion(ast) &&
      ast.types.every((t) => SchemaAST.isNull(t) || SchemaAST.isUndefined(t) || numeric(t)))
  );
}

function numericFields(amount: Schema.Struct<Fields>) {
  return Object.keys(amount.fields).filter((key) => numeric(amount.fields[key]!.ast));
}

// A worker can move to a new resource. Keep earlier observations readable without
// applying the new worker's request expressions to historical inputs.
export const withHistory = Effect.fnUntraced(function* (
  storage: Storage["Service"],
  pipeline: Pipeline.LogicalPlan,
  declared: Resources,
) {
  const catalog = usageCatalog(pipeline.name);
  yield* storage.defineTable(catalog);
  const stored = yield* storage.listRows(from(catalog).select((row) => row));
  const resources = new Map(declared);
  const added = [];

  for (const { id } of pipeline.functions) {
    for (const { name, usage } of declared.get(id) ?? []) {
      if (!stored.some((row) => row.functionId === id && row.name === name)) {
        added.push({ functionId: id, name, fields: numericFields(usage.schema.fields.amount) });
      }
    }
  }

  for (const { functionId, name, fields } of stored) {
    const known = resources.get(functionId) ?? [];

    if (known.some((resource) => resource.name === name)) {
      continue;
    }

    const options = { parseOptions: { onExcessProperty: "preserve" as const } };

    const amount = Schema.Struct(
      Object.fromEntries(
        fields.map((field) => [field, Schema.Finite.pipe(Schema.NullOr, Schema.optionalKey)]),
      ),
    ).annotate(options);

    resources.set(functionId, [
      ...known,
      {
        name,
        usage: usageTable(name, amount),
        physicalCalls: resourcePhysicalCalls(name, Schema.Struct({}).annotate(options), amount),
      },
    ]);
  }

  const plan = yield* Effect.fromResult(make(pipeline, resources));
  return {
    ...plan,
    registerResources: added.length ? storage.createRows(catalog, added) : Effect.void,
  };
});

function resourceRelations(name: Name, resource: UsageSource) {
  const { amount, physicalCallId, sequence } = resource.usage.schema.fields;
  return {
    fields: numericFields(amount),
    physicalCalls: {
      ...resource.physicalCalls,
      id: name("resourcePhysicalCalls", resource.name),
      schema: Schema.Struct(Rec.map(resource.physicalCalls.schema.fields, Schema.toType)),
    },
    observations: {
      kind: "table" as const,
      id: name("usage", resource.name),
      schema: Schema.Struct({
        physicalCallId,
        sequence,
        amount: Schema.Struct(Rec.map(amount.fields, Schema.toType)).annotate({
          parseOptions: { onExcessProperty: "preserve" },
        }),
      }),
      key: ["physicalCallId", "sequence"],
    },
  };
}

/** The relations and queries a pipeline declares, in the order to evaluate them. */
export function make(pipeline: Pipeline.LogicalPlan, resources: Resources = new Map()) {
  const name: Name = (kind, ...id) => [pipeline.name, kind, ...id].map(escape).join("/");

  const inboxes = new Map(pipeline.inboxes.map((item) => [item.id, inbox(name, item)]));
  const functions = new Map(pipeline.functions.map((fn) => [fn.id, fn]));
  const stored = relations(pipeline.name);

  const histories = new Map(
    [
      ...pipeline.functions.map(({ id, input, output, error }) =>
        history(stored, false, {
          id,
          input: Schema.toType(input),
          output,
          error,
          status: Fn.status(Schema.toType(output), Schema.toType(error)),
        }),
      ),
      ...pipeline.outboxes.map(({ id, query }) =>
        history(stored, true, {
          id,
          input: Outbox.Input(query),
          output: Schema.Void,
          error: Schema.String,
          status: Outbox.Status,
        }),
      ),
    ].map((item) => [item.id, item]),
  );

  const historyReads = new Map<string, Query<Fields>>();
  const resourceHistory = new Map<string, ReturnType<typeof resourceRelations>>();

  for (const fn of pipeline.functions) {
    for (const resource of resources.get(fn.id) ?? []) {
      if (!resourceHistory.has(resource.name)) {
        const relations = resourceRelations(name, resource);
        const { physicalCalls, observations } = relations;
        resourceHistory.set(resource.name, relations);

        historyReads.set(
          resource.physicalCalls.id,
          from(physicalCalls).select((row) => row),
        );

        historyReads.set(
          resource.usage.id,
          from(observations)
            .join(stored.physicalCalls, (u, p) => eq(u.physicalCallId, p.physicalCallId))
            .select(({ left, right }) => ({ ...left, functionId: right.functionId })),
        );
      }
    }

    const { logicalCalls, physicalCalls } = histories.get(fn.id)!;
    historyReads.set(fn.logicalCalls.id, LogicalCall.visible(logicalCalls));

    historyReads.set(
      fn.dependencies.id,
      LogicalCall.visibleDependencies(stored.requests, logicalCalls, stored.logicalCalls),
    );

    historyReads.set(fn.physicalCalls.id, PhysicalCall.visible(physicalCalls));
  }

  for (const outbox of pipeline.outboxes) {
    const { logicalCalls, physicalCalls } = histories.get(outbox.id)!;
    historyReads.set(outbox.deliveries.id, Outbox.visible(logicalCalls));
    historyReads.set(outbox.physicalCalls.id, PhysicalCall.visible(physicalCalls));
  }

  const sources = new Map<string, Source>(historyReads);

  for (const [id, inbox] of inboxes) {
    sources.set(id, inbox.all);
  }

  const lookups = new Map(
    pipeline.functions.map((fn): [string, Lookup] => [
      fn.id,
      { key: Fn.keyParts(fn), answers: histories.get(fn.id)!.answers },
    ]),
  );

  const calling = (
    id: string,
    query: Query<Fields>,
    sources: ReadonlyMap<string, Source>,
  ): Calling => {
    const uses = demand(query[Plan]).map(({ functionId, level, uses }, index) => {
      const schema = Schema.Struct({ key: Schema.String, input: functions.get(functionId)!.input });

      return {
        functionId,
        level,
        view: view(`${id}/uses/${index}`, { schema, [Plan]: uses }, { sources, lookups }),
      };
    });

    const levels = [...Map.groupBy(uses, ({ level }) => level)].sort(([a], [b]) => a - b);
    return {
      view: view(id, query, { sources, lookups }),
      levels: levels.map(([, uses]) => uses),
    };
  };

  const install = (kind: string, { id, query }: { id: string; query: Query<Fields> }) =>
    calling(name(kind, id), query, sources);

  const views = new Map(pipeline.views.map((item) => [item.id, install("view", item)]));

  for (const [id, { view }] of views) {
    sources.set(id, view);
  }

  // Every query to keep current, including views with no downstream consumer.
  const plans: Installed[] = [
    ...Array.from(views.values(), (item) => ({ ...item, outbox: undefined })),
    ...pipeline.outboxes.map((outbox) => ({ ...install("outbox", outbox), outbox: outbox.id })),
  ];

  const order = ordered(pipeline, plans, views, resources);

  // Settle each view once, before its readers, in first-use order.
  const upstream = (query: Query<Fields>) => {
    const ordered = new Map<string, Calling>();

    const visit = (reader: Query<Fields>) => {
      for (const id of inputs(reader)) {
        const target = views.get(id);

        if (target && !ordered.has(id)) {
          visit(target.view.query);
          ordered.set(id, target);
        }
      }
    };

    visit(query);
    return ordered;
  };

  const current = (query: Query<Fields>) => [
    ...upstream(query).values(),
    calling("current", query, sources),
  ];

  const inputsThrough = (position: number) =>
    new Map<string, Source>(Array.from(inboxes, ([id, { through }]) => [id, through(position)]));

  // An insert waits on the current history, limited to demand from its input prefix.
  const through = <A>(target: View<A>, position: number): View<A> => {
    const sources = inputsThrough(position);

    for (const [name, history] of historyReads) {
      sources.set(name, history);
    }

    for (const [name, { view }] of upstream(target.query)) {
      sources.set(name, { ...view, sources });
    }

    return { ...target, sources };
  };

  const finite = (query: Query<Fields>, position: number) => {
    const sources = inputsThrough(position);

    // Earlier steps can create history. Freeze it only when its first reader runs,
    // and keep that copy if the reader has to wait for an answer.
    const step = (id: string, reader: Query<Fields>) => {
      const reads = [...inputs(reader)].filter((name) => historyReads.has(name));

      const pin = Effect.fnUntraced(function* ({ listRows }: Pick<Storage["Service"], "listRows">) {
        for (const name of reads) {
          if (!sources.has(name)) {
            const stored = historyReads.get(name)!;
            const values = yield* listRows(stored);
            sources.set(name, { schema: Schema.toType(stored.schema), values });
          }
        }
      });

      return { ...calling(id, reader, sources), pin };
    };

    const steps = Array.from(upstream(query), ([name, { view }]) => {
      const target = step(view.id, view.query);
      sources.set(name, target.view);
      return target;
    });

    const result = step("finite", query);
    return { result: result.view, steps: [...steps, result] };
  };

  // The key under which a query looks up a logical call with this input. The database
  // computes it, so that it always agrees with the keys in `Uses`.
  const memoKey = (functionId: string, input: unknown): View<{ readonly key: string }> => {
    const { input: schema } = functions.get(functionId)!;
    const argument = { memoKey: functionId, argument: { path: ["use", "input"] } };

    const source = {
      schema: Schema.Struct({ use: Schema.Struct({ input: Schema.toType(schema) }) }),
      values: [{ use: { input } }],
    };

    return view(
      "key",
      {
        schema: Schema.Struct({ key: Schema.String }),
        [Plan]: { from: "argument", steps: [], select: { key: argument } },
      },
      { sources: new Map([["argument", source]]), lookups },
    );
  };

  return Result.map(order, (order) => ({
    id: pipeline.name,
    resourceHistory,
    inboxes,
    functions,
    histories,
    sources,
    lookups,
    views,
    order,
    through,
    finite,
    current,
    memoKey,
    tables: [
      ...Array.from(inboxes.values(), ({ table }) => table),
      ...Array.from(resourceHistory.values(), ({ observations }) => observations),
    ],
  }));
}

// Each query after the ones it reads.
function ordered(
  pipeline: Pipeline.LogicalPlan,
  plans: readonly Installed[],
  views: ReadonlyMap<string, Calling>,
  resources: Resources,
): Result.Result<readonly Installed[], EngineError> {
  // The views and outboxes that each name in a query depends on. A function's
  // history depends on everything that calls the function.
  const producers = new Map<string, readonly Installed[]>(
    pipeline.inboxes.map(({ id }) => [id, []]),
  );

  for (const [id, { view }] of views) {
    producers.set(
      id,
      plans.filter((plan) => plan.view === view),
    );
  }

  for (const { id, deliveries, physicalCalls } of pipeline.outboxes) {
    const writer = plans.filter((plan) => plan.outbox === id);
    producers.set(deliveries.id, writer);
    producers.set(physicalCalls.id, writer);
  }

  for (const fn of pipeline.functions) {
    const callers = plans.filter(({ view }) => calledFunctions(view.query).includes(fn.id));

    for (const { id } of [fn.logicalCalls, fn.physicalCalls, fn.dependencies]) {
      producers.set(id, callers);
    }

    for (const { usage, physicalCalls } of resources.get(fn.id) ?? []) {
      for (const { id } of [usage, physicalCalls]) {
        producers.set(id, [...(producers.get(id) ?? []), ...callers]);
      }
    }
  }

  const missing = plans
    .flatMap(({ view }) => [...inputs(view.query)])
    .find((id) => !producers.has(id));

  if (missing !== undefined) {
    return error(`Unknown input: ${missing}`);
  }

  const order = Graph.directed<Installed, undefined>((graph) => {
    const nodes = new Map(plans.map((plan) => [plan, Graph.addNode(graph, plan)]));

    for (const [plan, node] of nodes) {
      for (const id of inputs(plan.view.query)) {
        for (const producer of producers.get(id)!) {
          Graph.addEdge(graph, nodes.get(producer)!, node, undefined);
        }
      }
    }
  });

  return Graph.isAcyclic(order)
    ? Result.succeed([...order.pipe(Graph.topo(), Graph.values)])
    : error("Cyclic view or execution dependency");
}

/** Why a query can't run against this plan, if it can't. */
export function invalid({ functions, sources }: PipelinePlan, query: Query<Fields>) {
  const unknown = calledFunctions(query).find((id) => !functions.has(id));

  if (unknown !== undefined) {
    return `Unknown function: ${unknown}`;
  }

  const missing = [...inputs(query)].find((id) => !sources.has(id));
  return missing === undefined ? undefined : `Unknown input: ${missing}`;
}
