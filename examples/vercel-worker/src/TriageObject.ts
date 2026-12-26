import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import { LocalPipelineEngine, WorkerHttp } from "@tractorbeam/pipelines";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";

import { Classifier, ClassifierSecret } from "./Classifier";
import { Causes, Failures, Triage, Unclassified } from "./Triage";

// One object owns the pipeline: it is the single writer to its SQLite
// database, which keeps failures, classifications and pending calls.
export default class TriageObject extends Cloudflare.DurableObject<TriageObject>()(
  "TriageObject",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;

    // Alchemy deploys the function first and binds its URL and secret here.
    const classifier = yield* Classifier;
    const classifierUrl = yield* classifier.url;
    const { text } = yield* ClassifierSecret;
    const classifierSecret = yield* text;

    // Alchemy runs this Effect each time Cloudflare activates the object.
    // oxlint-disable-next-line effecttsgo/return-effect-in-gen
    return Effect.gen(function* () {
      const url = yield* classifierUrl;
      const secret = yield* classifierSecret;

      const Client = Layer.effect(
        HttpClient.HttpClient,
        Effect.map(HttpClient.HttpClient, (client) =>
          client.pipe(
            HttpClient.mapRequest(HttpClientRequest.bearerToken(secret)),
            // Report Vercel's status instead of a failure to decode its error page.
            HttpClient.filterStatusOk,
          ),
        ),
      ).pipe(Layer.provide(FetchHttpClient.layer));

      const services = yield* Layer.build(
        LocalPipelineEngine.layerSql(Triage, WorkerHttp.layerProtocol({ url })).pipe(
          Layer.provide(SqliteClient.layer({ storage: state.raw.storage })),
          Layer.provide(Client),
        ),
      ).pipe(Effect.orDie);

      const triage = Context.get(services, Triage);

      return {
        send: (failures: readonly (typeof Failures.schema.Type)[]) =>
          triage.evaluate(Failures.insert(failures)).pipe(Effect.orDie),
        causes: () =>
          triage.snapshot(Causes).pipe(
            Effect.map(({ rows }) => rows),
            Effect.orDie,
          ),
        unclassified: () => triage.evaluate(Unclassified).pipe(Effect.orDie),
      };
    });
  }),
) {}
