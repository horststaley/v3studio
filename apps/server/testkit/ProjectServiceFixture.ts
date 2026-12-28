import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EventId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../src/config.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../src/orchestration-v2/runtimeLayer.ts";
import * as ProjectEnrichmentService from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../src/project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../src/project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../src/project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";

/** The real project service over the caller's database, holding `projects`. */
export function projectServiceLayer(projects: ReadonlyArray<OrchestrationProjectShell>) {
  const seededIdentities = new Map<string, RepositoryIdentity | null>();
  for (const project of projects) {
    if (project.repositoryIdentity != null) {
      seededIdentities.set(project.workspaceRoot, project.repositoryIdentity);
    }
  }
  const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const workspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const identityResolver = Layer.succeed(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
    RepositoryIdentityResolver.RepositoryIdentityResolver.of({
      resolve: (cwd) => Effect.succeed(seededIdentities.get(cwd) ?? null),
    }),
  );
  const enrichmentLayer = ProjectEnrichmentService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        identityResolver,
        ProjectFaviconResolver.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              workspacePaths,
              T3ProjectFileLoader.layer.pipe(Layer.provide(NodeServices.layer)),
              NodeServices.layer,
            ),
          ),
        ),
      ),
    ),
  );
  const projectDeps = Layer.mergeAll(
    ProjectStore.layer,
    enrichmentLayer,
    ServerConfig.layerTest("/w", { prefix: "t3-issue-service-" }),
    ServerSettings.layerTest(),
    workspacePaths,
  ).pipe(Layer.provideMerge(node));
  const seeded = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      for (const [index, project] of projects.entries()) {
        yield* store
          .apply({
            sequence: index + 1,
            eventId: EventId.make(`issue-fixture-project:${index + 1}`),
            aggregateKind: "project",
            aggregateId: project.id,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            occurredAt: project.createdAt,
            payload: {
              projectId: project.id,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              scripts: project.scripts,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
            },
          })
          .pipe(Effect.orDie);
        if (project.repositoryIdentity != null) {
          yield* enrichment.readRepositoryIdentity(project.workspaceRoot);
        }
      }
    }),
  );
  return RuntimeLayer.layerProjectService.pipe(Layer.provide(seeded), Layer.provide(projectDeps));
}
