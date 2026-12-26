import * as Bundle from "alchemy/Bundle";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { VercelFunction } from "./VercelFunction";

const Project = Schema.Struct({ id: Schema.String, name: Schema.String });

const Domains = Schema.Struct({
  domains: Schema.NonEmptyArray(Schema.Struct({ name: Schema.String })),
});

const Deployment = Schema.Struct({
  id: Schema.String,
  readyState: Schema.String,
  // Set once the production URL serves this deployment.
  aliasAssigned: Schema.optional(Schema.Unknown),
  errorMessage: Schema.String.pipe(Schema.NullOr, Schema.optional),
});

class DeploymentFailed extends Schema.TaggedError<DeploymentFailed>()("DeploymentFailed", {
  message: Schema.String,
}) {}

// The name depends only on the stack, stage and Alchemy's instance ID, so
// `read` can find a project whose first deployment was interrupted.
const projectName = (id: string) => createPhysicalName({ id, lowercase: true, maxLength: 63 });

export const layer = Provider.effect(
  VercelFunction,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const path = yield* Path.Path;

    const send = Effect.fn("Vercel.send")(function* (request: HttpClientRequest.HttpClientRequest) {
      const token = yield* Config.Redacted("VERCEL_TOKEN");
      const teamId = yield* Config.option(Config.String("VERCEL_TEAM_ID"));

      return yield* request.pipe(
        HttpClientRequest.prependUrl("https://api.vercel.com"),
        HttpClientRequest.bearerToken(token),
        Option.isSome(teamId)
          ? HttpClientRequest.setUrlParam("teamId", teamId.value)
          : (self) => self,
        http.execute,
      );
    });

    const post = Effect.fn("Vercel.post")(function* (url: string, body: unknown) {
      const request = yield* HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJson(body));

      return yield* send(request).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    });

    const findProject = Effect.fn("Vercel.findProject")(function* (idOrName: string) {
      const response = yield* send(HttpClientRequest.get(`/v9/projects/${idOrName}`));

      if (response.status === 404) {
        return undefined;
      }

      return yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Project)),
      );
    });

    // Vercel assigns the domain when it creates the project. It can differ from
    // the project name, whose own vercel.app domain may belong to someone else.
    const productionUrl = Effect.fn("Vercel.productionUrl")(function* (projectId: string) {
      const { domains } = yield* send(
        HttpClientRequest.get(`/v9/projects/${projectId}/domains`),
      ).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Domains)),
      );

      return `https://${domains[0].name}/api`;
    });

    // One file with every dependency inlined, so Vercel installs nothing.
    const bundle = (main: string) =>
      Bundle.build(
        {
          input: path.resolve(main),
          platform: "node",
          resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
        },
        { format: "esm", codeSplitting: false },
      );

    const waitUntilServing = (id: string) =>
      send(HttpClientRequest.get(`/v13/deployments/${id}`)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Deployment)),
        Effect.tap(({ readyState, errorMessage }) =>
          ["ERROR", "CANCELED", "BLOCKED"].includes(readyState)
            ? DeploymentFailed.make({ message: errorMessage ?? `Vercel reported ${readyState}` })
            : Effect.void,
        ),
        Effect.repeat({
          schedule: Schedule.spaced("2 seconds"),
          until: ({ readyState, aliasAssigned }) => readyState === "READY" && !!aliasAssigned,
        }),
        Effect.timeout("5 minutes"),
      );

    return {
      stables: ["projectId", "url"],

      read: Effect.fn("Vercel.read")(function* ({ id, output }) {
        const project = yield* findProject(output?.projectId ?? (yield* projectName(id)));

        return (
          project && {
            projectId: project.id,
            url: yield* productionUrl(project.id),
            hash: output?.hash ?? "",
          }
        );
      }),

      // Alchemy compares the props. Compare the code here.
      diff: Effect.fn("Vercel.diff")(function* ({ news, output }) {
        if (!output || !isResolved(news)) {
          return undefined;
        }

        const { hash } = yield* bundle(news.main);
        return hash === output.hash ? undefined : { action: "update" };
      }),

      reconcile: Effect.fn("Vercel.reconcile")(function* ({ id, news, output }) {
        const { files, hash } = yield* bundle(news.main);
        const name = yield* projectName(id);

        const project =
          (yield* findProject(output?.projectId ?? name)) ??
          (yield* post("/v11/projects", { name, framework: null }).pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Project)),
          ));

        yield* post(
          `/v10/projects/${project.id}/env?upsert=true`,
          Object.entries(news.env).map(([key, value]) => ({
            key,
            value: Redacted.value(value),
            type: "sensitive",
            target: ["production"],
          })),
        );

        const deployment = yield* post("/v13/deployments?forceNew=1", {
          name: project.name,
          project: project.id,
          target: "production",
          files: [{ file: "api/index.mjs", data: files[0].content }],
          projectSettings: { framework: null, nodeVersion: "24.x" },
        }).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Deployment)));

        yield* waitUntilServing(deployment.id);

        return { projectId: project.id, url: yield* productionUrl(project.id), hash };
      }),

      // Deleting the project deletes its deployments and secrets.
      delete: Effect.fn("Vercel.delete")(function* ({ output }) {
        const response = yield* send(HttpClientRequest.delete(`/v9/projects/${output.projectId}`));

        if (response.status !== 404) {
          yield* HttpClientResponse.filterStatusOk(response);
        }
      }),
    };
  }),
);
