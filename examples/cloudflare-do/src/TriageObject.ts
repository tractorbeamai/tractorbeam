import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import { LocalPipelineEngine } from "@tractorbeam/pipelines";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Causes, Failures, Triage, Unclassified } from "./Triage";

// One object owns the pipeline: it is the single writer to its SQLite
// database, which keeps batch IDs, classifications and pending calls.
export default class TriageObject extends Cloudflare.DurableObject<TriageObject>()(
  "TriageObject",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const ai = yield* Cloudflare.Workers.AI();

    const Model = ai.model({
      model: "@cf/thinkingmachines/inkling-2-small",
      parameters: { temperature: 0 },
    });

    // Alchemy runs this Effect each time Cloudflare activates the object.
    // oxlint-disable-next-line effecttsgo/return-effect-in-gen
    return Effect.gen(function* () {
      // Built once per activation. Reopening the pipeline resumes work an
      // earlier activation left pending.
      const services = yield* Layer.build(
        LocalPipelineEngine.layerSql(Triage).pipe(
          Layer.provide(SqliteClient.layer({ storage: state.raw.storage })),
          Layer.provide(Model),
        ),
      ).pipe(Effect.orDie);

      const triage = Context.get(services, Triage);

      return {
        // Waits until every failure in the batch is classified or has run
        // out of attempts. Resending a batch ID waits for it without adding its rows again.
        send: (batchId: string, failures: readonly (typeof Failures.schema.Type)[]) =>
          triage.evaluate(Failures.insert(failures), { id: batchId }).pipe(Effect.orDie),
        causes: () =>
          triage.snapshot(Causes).pipe(
            Effect.map(({ rows }) => rows),
            Effect.orDie,
          ),
        unclassified: () => triage.evaluate(Unclassified).pipe(Effect.orDie),
      };
    });
    // The object's entry point: Alchemy attaches the Workers AI binding here.
    // oxlint-disable-next-line effecttsgo/strict-effect-provide
  }).pipe(Effect.provide(Cloudflare.Workers.AIBinding)),
) {}
