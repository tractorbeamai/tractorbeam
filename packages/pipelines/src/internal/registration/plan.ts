import * as Effect from "effect/Effect";
import * as Graph from "effect/Graph";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import { type Reads, table } from "../database/database.ts";
import { EngineError } from "../engine.ts";
import * as PhysicalCall from "../execution/attempt.ts";
import * as LogicalCall from "../execution/call.ts";
import * as Fn from "../fn.ts";
import * as Outbox from "../outbox.ts";
import {
  calledFunctions,
  eq,
  type Expression,
  expression,
  from,
  inArray,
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
import { encode } from "../query/value.ts";
import type { Requirement } from "../scheduling/resource.ts";
import { demand } from "./demand.ts";
import type * as Pipeline from "./pipeline.ts";

const Receipt = Schema.Struct({
  inbox: Schema.String,
  key: Schema.String,
  id: Schema.String,
  since: Schema.Int,
});

export type Receipt = typeof Receipt.Type;

// One use of a function by a query. Equal calls have equal keys.
export type Use = { readonly functionId: string; readonly key: string; readonly input: unknown };

// A row for each use of one function by a query, as far as recorded answers show.
export type Uses = {
  readonly functionId: string;
  readonly view: View<Omit<Use, "functionId">>;
};

// A query with the calls it makes. A finite query settles each level before the next.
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

  while (names.has(`${prefix}since`) || names.has(`${prefix}index`)) {
    prefix += "_";
  }

  const position = `${prefix}since`;
  const offset = `${prefix}index`;

  const row = Schema.Struct({
    ...Rec.map(fields, Schema.toType),
    [position]: Schema.Int,
    [offset]: Schema.Int,
  });

  const events = table(name("inbox", id), row, {
    key: (value) => encode([value[position], value[offset]]),
  });

  const event = Rec.map(fields, (field, key) => expression(field, { path: [key] }));

  return {
    table: events,
    row: (since: number, index: number, value: unknown) => ({
      ...(value as object),
      [position]: since,
      [offset]: index,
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

function execution(name: (kind: string) => string) {
  // Memo keys include the function ID. Deliveries use their UUID instead.
  const calls = table(name("logicalCalls"), LogicalCall.Request(Schema.Json), {
    key: (call) => call.memoKey,
  });

  const physicalCalls = table(name("physicalCalls"), PhysicalCall.Stored, {
    key: (call) => call.physicalCallId,
  });

  const dependencies = table(name("dependencies"), LogicalCall.Dependency, {
    key: ({ parentLogicalCallId, sequence }) => encode([parentLogicalCallId, sequence]),
  });

  const decisions = table(name("decisions"), LogicalCall.Decision(LogicalCall.Status), {
    key: (decision) => decision.logicalCallId,
  });

  const tables = { calls, physicalCalls, dependencies, decisions };

  return {
    ...tables,
    tables: Object.values(tables),
    logicalCalls: {
      kind: "view" as const,
      id: "logicalCalls",
      schema: LogicalCall.Stored,
      source: LogicalCall.derive({ calls, physicalCalls, decisions }),
    },
  };
}

// Only a single procedure's rows can use its codecs. Writes know the procedure;
// queries restrict the shared tables to it before decoding any results.
function history(
  tables: ReturnType<typeof execution>,
  outbox: boolean,
  { id, input, output, error, status }: Procedure,
) {
  const request = { ...tables.calls, schema: LogicalCall.Request(input) };
  const decision = { ...tables.decisions, schema: LogicalCall.Decision(status) };
  const logical = { ...tables.logicalCalls, schema: LogicalCall.LogicalCall(input, status) };

  const physical = {
    ...tables.physicalCalls,
    schema: PhysicalCall.PhysicalCall({ output, error }),
  };

  const logicalCalls = from(logical)
    .where((call) => eq(call.functionId, id))
    .select((call) => call);

  const physicalCalls = from(physical)
    .where((call) => eq(call.functionId, id))
    .select((call) => call);

  const decodeInput = input.pipe(Schema.toType, Schema.toCodecJson, Schema.decodeUnknownEffect);

  const decodeResult = Schema.decodeUnknownEffect(
    Schema.Option(
      Schema.Result(
        output.pipe(Schema.toType, Schema.toCodecJson),
        error.pipe(Schema.toType, Schema.toCodecJson),
      ),
    ),
  );

  return {
    id,
    outbox,
    request,
    decision,
    physical,
    logicalCalls,
    physicalCalls,
    decodeInput,
    decodeResult,
  };
}

// Where a query finds the recorded outcomes of a function's calls.
function answers(fn: Fn.Logical, { logicalCalls }: History): Lookup {
  const recorded = from(logicalCalls)
    .where((call) => eq(call.status._tag, "Succeeded"))
    .select((call) => ({ key: call.memoKey, value: call.status.value }));

  return {
    key: Fn.keyParts(fn),
    // Every function's success has a value.
    recorded: recorded as Lookup["recorded"],
    settled: from(logicalCalls)
      .where(({ status }) => inArray(status._tag, ["Succeeded", "Failed", "Indeterminate"]))
      .select((call) => ({ key: call.memoKey })),
  };
}

export type UsageSource = Pick<Requirement<never>, "name" | "usage">;
export type Resources = ReadonlyMap<string, readonly UsageSource[]>;

// Inspection can run without the worker. Even a field with only null observations
// needs its declared numeric type to distinguish an unknown total from a label.
export function usageCatalog(pipeline: string) {
  return table(
    `tb_usage/${escape(pipeline)}`,
    Schema.Struct({
      functionId: Schema.String,
      resources: Schema.Array(
        Schema.Struct({ name: Schema.String, fields: Schema.Array(Schema.String) }),
      ),
    }),
    { key: ({ functionId }) => functionId },
  );
}

function numeric(ast: SchemaAST.AST): boolean {
  return (
    SchemaAST.isNumber(ast) ||
    (SchemaAST.isLiteral(ast) && typeof ast.literal === "number") ||
    (SchemaAST.isUnion(ast) && ast.types.every((t) => SchemaAST.isNull(t) || numeric(t)))
  );
}

export function numericFields(amount: Schema.Struct<Fields>) {
  return Object.keys(amount.fields).filter((key) => numeric(amount.fields[key]!.ast));
}

function measurements(name: Name, resource: UsageSource) {
  const { amount, ...metadata } = resource.usage.schema.fields;

  const schema = Schema.Struct({
    ...metadata,
    amount: Schema.Struct(Rec.map(amount.fields, Schema.toType)),
  });

  return table(name("consumption", resource.name), schema, {
    key: ({ physicalCallId, sequence }) => encode([physicalCallId, sequence]),
  });
}

/** The relations and queries a pipeline declares, in the order to evaluate them. */
export function make(pipeline: Pipeline.LogicalPlan, resources: Resources = new Map()) {
  const name: Name = (kind, ...id) => [pipeline.name, kind, ...id].map(escape).join("/");

  const system = (kind: string) => `tb_${kind}/${escape(pipeline.name)}`;

  const clock = table(
    system("clock"),
    Schema.Struct({ position: Schema.Int, nextSequence: Schema.Int }),
    { key: () => "" },
  );

  const receipts = table(system("receipts"), Receipt, {
    key: ({ inbox, key }) => encode([inbox, key]),
  });

  const inboxes = new Map(pipeline.inboxes.map((item) => [item.id, inbox(name, item)]));
  const functions = new Map(pipeline.functions.map((fn) => [fn.id, fn]));
  const tables = execution(system);
  const catalog = usageCatalog(pipeline.name);

  const histories = new Map(
    [
      ...pipeline.functions.map(({ id, input, output, error }) =>
        history(tables, false, {
          id,
          input: Schema.toType(input),
          output,
          error,
          status: Fn.status(Schema.toType(output), Schema.toType(error)),
        }),
      ),
      ...pipeline.outboxes.map(({ id, query }) =>
        history(tables, true, {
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
  const usage = new Map<string, ReturnType<typeof measurements>>();

  for (const fn of pipeline.functions) {
    for (const resource of resources.get(fn.id) ?? []) {
      if (!usage.has(resource.name)) {
        const rows = measurements(name, resource);
        usage.set(resource.name, rows);

        historyReads.set(
          resource.usage.id,
          from(rows).select((row) => row),
        );
      }
    }

    const { logicalCalls, physicalCalls } = histories.get(fn.id)!;
    historyReads.set(fn.logicalCalls.id, LogicalCall.visible(logicalCalls));

    historyReads.set(
      fn.dependencies.id,
      LogicalCall.visibleDependencies(tables.dependencies, logicalCalls),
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
    pipeline.functions.map((fn) => [fn.id, answers(fn, histories.get(fn.id)!)]),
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
    // and keep that copy if the reader has to wait for a call.
    const step = (id: string, reader: Query<Fields>) => {
      const reads = [...inputs(reader)].filter((name) => historyReads.has(name));

      const pin = Effect.fnUntraced(function* (db: Reads) {
        for (const name of reads) {
          if (!sources.has(name)) {
            const stored = historyReads.get(name)!;
            const values = yield* db.rows(stored);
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

  // The key under which a query looks up a call with this input. The database
  // computes it, so that it always agrees with the keys in `Uses`.
  const memoKey = (functionId: string, input: unknown): View<{ readonly key: string }> => {
    const { input: schema } = functions.get(functionId)!;
    const argument = { memoKey: functionId, argument: { path: ["call", "input"] } };

    const source = {
      schema: Schema.Struct({ call: Schema.Struct({ input: Schema.toType(schema) }) }),
      values: [{ call: { input } }],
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
    name,
    clock,
    receipts,
    ...tables,
    catalog,
    usage,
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
      clock,
      receipts,
      catalog,
      ...Array.from(inboxes.values(), ({ table }) => table),
      ...usage.values(),
      ...tables.tables,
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

    for (const { usage } of resources.get(fn.id) ?? []) {
      producers.set(usage.id, [...(producers.get(usage.id) ?? []), ...callers]);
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
