import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import { LocalPipelineEngine, WorkerHttp } from "@tractorbeam/pipelines";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Layer from "effect/Layer";

import { Causes, Failures, Triage, Unclassified } from "./Triage";

// One object owns the pipeline: it is the single writer to its SQLite
// database, which keeps batch IDs, classifications and pending calls.
export default class TriageObject extends Cloudflare.DurableObject<TriageObject>()(
  "TriageObject",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const send = yield* Cloudflare.Workers.Fetch(Cloudflare.Worker.ref("Classifier"));

    // The service binding routes requests to Classifier without public DNS.
    const Protocol = WorkerHttp.layerProtocol({ url: "https://classifier.internal/rpc" });

    // Alchemy runs this Effect each time Cloudflare activates the object.
    // oxlint-disable-next-line effecttsgo/return-effect-in-gen
    return Effect.gen(function* () {
      const runtime = yield* RuntimeContext;

      const client = HttpClient.make((request) =>
        send(request).pipe(
          Effect.provideService(RuntimeContext, runtime),
          Effect.mapError((reason) => new HttpClientError.HttpClientError({ reason })),
        ),
      );

      const services = yield* Layer.build(
        LocalPipelineEngine.layerSql(Triage, Protocol).pipe(
          Layer.provide(SqliteClient.layer({ storage: state.raw.storage })),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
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
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Register the service binding at object initialization.
  }).pipe(Effect.provide(Cloudflare.Workers.FetchBinding)),
) {}
