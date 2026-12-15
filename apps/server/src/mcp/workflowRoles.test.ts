import { assert, expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { DeviceToolkit } from "./toolkits/device/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { HtmlToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";
import { TOOL_CALL, TOOL_SEARCH } from "./McpToolExposure.ts";
import {
  BUILDER_REFUSED,
  credentialStep,
  READ_ONLY_TOOLS,
  roleReaches,
  sameStep,
} from "./workflowRoles.ts";

const declared: Record<string, Tool.Any> = {
  ...DeviceToolkit.tools,
  ...EnvironmentToolkit.tools,
  ...HtmlToolkit.tools,
  ...IssuesToolkit.tools,
  ...OrchestratorToolkit.tools,
  ...PreviewControlsToolkit.tools,
  ...PreviewToolkit.tools,
  ...ProjectToolkit.tools,
  ...PullRequestsToolkit.tools,
  ...ThemeToolkit.tools,
  ...ThreadToolkit.tools,
  ...WorkflowToolkit.tools,
  ...WorktreeToolkit.tools,
};

it("gives reviewers and dispatch only tools declared read-only, and names only real tools", () => {
  for (const name of READ_ONLY_TOOLS) {
    if (name === TOOL_SEARCH || name === TOOL_CALL) continue;
    const tool = declared[name];
    expect(tool, name).toBeDefined();
    expect(Context.get(tool!.annotations, Tool.Readonly), name).toBe(true);
  }
  for (const name of BUILDER_REFUSED) expect(declared[name], name).toBeDefined();
});

it("lets a role reach only threads that do no more, and keeps a credential its step still fits", () => {
  const roles = [undefined, "builder", "reviewer", "dispatch"] as const;
  assert.deepEqual(
    roles.map((caller) => roles.filter((target) => roleReaches(caller, target))),
    [
      [...roles],
      ["builder", "reviewer", "dispatch"],
      ["reviewer", "dispatch"],
      ["reviewer", "dispatch"],
    ],
  );
  const step = {
    environmentId: EnvironmentId.make("environment-workflow-roles"),
    runId: "run-1",
    workflow: "ship",
    step: "build",
  };
  // A step without a role carries nothing, so its credential stays as one without.
  assert.deepEqual(credentialStep(step), {});
  assert.isTrue(sameStep({}, credentialStep(step)));
  assert.isTrue(sameStep({}, credentialStep(undefined)));
  const builder = credentialStep({ ...step, role: "builder" });
  assert.deepEqual(builder, { workflowRole: "builder", workflowRun: { ...step, role: "builder" } });
  assert.isTrue(sameStep(builder, credentialStep({ ...step, role: "builder" })));
  assert.isFalse(sameStep({}, builder));
  assert.isFalse(sameStep(builder, credentialStep({ ...step, step: "test", role: "builder" })));
  assert.isFalse(sameStep(builder, credentialStep({ ...step, role: "reviewer" })));
});

// One tool of each kind under its real name: a settings tool, an ordinary write and a read.
const probe = (name: string) =>
  Tool.make(name, {
    description: `Probe ${name}.`,
    success: Schema.Struct({ ok: Schema.Boolean }),
  });
const ProbeToolkit = Toolkit.make(
  probe("t3_theme_set"),
  probe("t3_thread_organize"),
  probe("t3_thread_search"),
);
const ok = McpToolAccess.reads(() => Effect.succeed({ ok: true }));

const environment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-workflow-roles")),
  getDescriptor: Effect.die("unused"),
});

const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "workflow-roles", version: "1.0.0" },
};

it.effect(
  "a step's role decides which tools its thread lists and may call, whatever else it has",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const tokens: Record<string, string> = {};
        for (const role of [undefined, "builder", "reviewer", "dispatch"] as const) {
          const issued = yield* registry.issue({
            threadId: ThreadId.make(`thread-${role ?? "none"}`),
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            workflowRole: role,
          });
          tokens[role ?? "none"] = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
        }
        const layerServer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.toolkitRegistration(
              ProbeToolkit,
              McpToolAccess.toLayer(ProbeToolkit, {
                t3_theme_set: ok,
                t3_thread_organize: ok,
                t3_thread_search: ok,
              }),
            ),
            McpHttpServer.layerToolSearch,
            McpHttpServer.layerWorkflowRoles,
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
        );
        yield* HttpRouter.serve(layerServer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.build);
        const http = yield* HttpClient.HttpClient;
        const request = (caller: string, method: string, params: object) =>
          http
            .pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken(tokens[caller] ?? "")))
            .post("/mcp", {
              headers: {
                accept: "application/json, text/event-stream",
                "mcp-method": method,
                ...("name" in params && typeof params.name === "string"
                  ? { "mcp-name": params.name }
                  : {}),
                "mcp-protocol-version": "2026-07-28",
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method,
                  params: { ...params, _meta: meta },
                }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((response) => response.json),
              Effect.map(
                (body) =>
                  body as {
                    readonly result?: {
                      readonly tools?: ReadonlyArray<{ readonly name: string }>;
                      readonly isError?: boolean;
                    };
                    readonly error?: { readonly message: string };
                  },
              ),
            );
        const listed = (token: string) =>
          request(token, "tools/list", {}).pipe(
            Effect.map((body) => (body.result?.tools ?? []).map((tool) => tool.name).toSorted()),
          );
        // Whether the call reached its handler.
        const reached = (token: string, name: string) =>
          request(token, "tools/call", { name, arguments: {} }).pipe(
            Effect.map((body) => body.result !== undefined && body.result.isError !== true),
          );
        const reachedThroughToolCall = (token: string, name: string) =>
          request(token, "tools/call", {
            name: TOOL_CALL,
            arguments: { name, arguments: {} },
          }).pipe(Effect.map((body) => body.result !== undefined && body.result.isError !== true));
        const probes = ["t3_theme_set", "t3_thread_organize", "t3_thread_search"];
        const outcomes = (token: string) =>
          Effect.gen(function* () {
            return {
              listed: yield* listed(token),
              called: yield* Effect.forEach(probes, (name) => reached(token, name)),
              throughToolCall: yield* Effect.forEach(probes, (name) =>
                reachedThroughToolCall(token, name),
              ),
            };
          });

        expect(yield* outcomes("none")).toEqual({
          listed: probes,
          called: [true, true, true],
          throughToolCall: [true, true, true],
        });
        expect(yield* outcomes("builder")).toEqual({
          listed: ["t3_thread_organize", "t3_thread_search"],
          called: [false, true, true],
          throughToolCall: [false, true, true],
        });
        for (const role of ["reviewer", "dispatch"]) {
          expect(yield* outcomes(role), role).toEqual({
            listed: ["t3_thread_search"],
            called: [false, false, true],
            throughToolCall: [false, false, true],
          });
        }
      }),
    ).pipe(
      Effect.provide(
        McpSessionRegistry.layer.pipe(
          Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, environment)),
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provide(NodeCrypto.layer),
        ),
      ),
    ),
);
