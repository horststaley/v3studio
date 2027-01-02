import { assert, expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { DeviceToolkit } from "./toolkits/device/tools.ts";
import { DispatchToolkit } from "./toolkits/dispatch/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { HtmlToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { LoginsToolkit } from "./toolkits/logins/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PictureSlotsToolkit, PicturesViewToolkit } from "./toolkits/pictures/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { StudioToolkit } from "./toolkits/studio/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";
import { TOOL_CALL, TOOL_SEARCH } from "./McpToolExposure.ts";
import {
  BUILDER_TOOLS,
  callerRunHolds,
  DISPATCHER_TOOLS,
  credentialStep,
  readOnlyStep,
  ROLE_TOOLS,
  roleAllows,
  STUDIO_TOOLS,
  roleReaches,
  sameStep,
  unreadStep,
} from "./workflowRoles.ts";

const declared: Record<string, Tool.Any> = {
  ...DeviceToolkit.tools,
  ...DispatchToolkit.tools,
  ...EnvironmentToolkit.tools,
  ...HtmlToolkit.tools,
  ...IssuesToolkit.tools,
  ...LoginsToolkit.tools,
  ...OrchestratorToolkit.tools,
  ...PictureSlotsToolkit.tools,
  ...PicturesViewToolkit.tools,
  ...PreviewControlsToolkit.tools,
  ...PreviewToolkit.tools,
  ...ProjectToolkit.tools,
  ...PullRequestsToolkit.tools,
  ...StudioToolkit.tools,
  ...ThemeToolkit.tools,
  ...ThreadToolkit.tools,
  ...WorkflowToolkit.tools,
  ...WorktreeToolkit.tools,
};

it("gives a role only the tools it lists, which are real, and refuses every other tool", () => {
  for (const name of BUILDER_TOOLS) {
    if (name === TOOL_SEARCH || name === TOOL_CALL) continue;
    expect(declared[name], name).toBeDefined();
  }
  // Every reviewer's and dispatcher's tool but the caller's own output only reads.
  for (const name of ROLE_TOOLS) {
    if (name === TOOL_SEARCH || name === TOOL_CALL || name === "t3_submit_output") continue;
    expect(Context.get(declared[name]!.annotations, Tool.Readonly), name).toBe(true);
  }
  for (const name of ROLE_TOOLS) expect(BUILDER_TOOLS.has(name), name).toBe(true);
  // A tool missing from the lists, as every new tool is, no role may call.
  const unlisted = [...Object.keys(declared), "t3_a_tool_added_later"].filter(
    (name) => !BUILDER_TOOLS.has(name),
  );
  expect(unlisted).toContain("pull_request_merge");
  expect(unlisted).toContain("t3_thread_launch");
  expect(unlisted).toContain("preview_open");
  for (const name of unlisted) {
    for (const role of ["builder", "reviewer", "dispatch"] as const)
      expect(roleAllows(role, name), `${role} ${name}`).toBe(false);
    expect(roleAllows(undefined, name), name).toBe(true);
  }
  for (const name of BUILDER_TOOLS) {
    expect(roleAllows("builder", name), name).toBe(true);
    for (const role of ["reviewer", "dispatch"] as const)
      expect(roleAllows(role, name), `${role} ${name}`).toBe(ROLE_TOOLS.has(name));
  }
});

it("gives a project's dispatcher reads of its project, its runs and its own tool, and nothing that merges, answers or starts", () => {
  for (const name of DISPATCHER_TOOLS) {
    if (name === TOOL_SEARCH || name === TOOL_CALL) continue;
    expect(declared[name], name).toBeDefined();
  }
  expect([...DISPATCHER_TOOLS].filter((name) => !ROLE_TOOLS.has(name)).toSorted()).toEqual([
    "list_issues",
    "read_issue",
    "t3_dispatch",
    "t3_logins",
    "t3_workflow",
  ]);
  for (const name of [...Object.keys(declared), "t3_a_tool_added_later"]) {
    expect(roleAllows("dispatcher", name), name).toBe(DISPATCHER_TOOLS.has(name));
  }
  for (const name of ["pull_request_merge", "update_issue", "t3_thread_send", "schedule_task"]) {
    expect(roleAllows("dispatcher", name), name).toBe(false);
  }
  // Neither its own tool nor the workflow runs are another role's.
  for (const role of ["builder", "reviewer", "dispatch"] as const) {
    expect(roleAllows(role, "t3_dispatch"), role).toBe(false);
    expect(roleAllows(role, "t3_workflow"), role).toBe(false);
  }
});

it("gives the Studio chat its one tool, and no one else that tool", () => {
  expect([...STUDIO_TOOLS]).toEqual(["t3_studio"]);
  expect(Object.keys(StudioToolkit.tools)).toEqual(["t3_studio"]);
  for (const name of [...Object.keys(declared), "t3_a_tool_added_later"]) {
    expect(roleAllows("studio", name), name).toBe(name === "t3_studio");
  }
  for (const role of ["builder", "reviewer", "dispatch", "dispatcher"] as const) {
    expect(roleAllows(role, "t3_studio"), role).toBe(false);
    // It changes settings, so no step's agent writes to it.
    expect(roleReaches(role, "studio"), role).toBe(false);
  }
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

  // A step reads only threads of its own run, here; none without a role is held.
  const mine = Option.some({ ...step, step: "review", role: "reviewer" as const });
  assert.isTrue(callerRunHolds(builder, mine));
  assert.isTrue(callerRunHolds(builder, Option.some({ ...step, step: "plain" })));
  assert.isFalse(callerRunHolds(builder, Option.some({ ...step, runId: "run-2" })));
  assert.isFalse(
    callerRunHolds(
      builder,
      Option.some({ ...step, environmentId: EnvironmentId.make("environment-elsewhere") }),
    ),
  );
  assert.isFalse(callerRunHolds(builder, Option.some(undefined)));
  assert.isFalse(callerRunHolds(builder, Option.none()));
  assert.isFalse(callerRunHolds({ workflowRole: "builder" }, mine));
  assert.isTrue(callerRunHolds({}, Option.none()));
  assert.isTrue(callerRunHolds(undefined, Option.some(undefined)));

  // A thread whose role can't be read keeps only a read-only credential, never a wider one.
  const reviewer = credentialStep({ ...step, role: "reviewer" });
  assert.deepEqual(unreadStep(Option.some(reviewer)), reviewer);
  assert.deepEqual(unreadStep(Option.some({ workflowRole: "dispatch" })), {
    workflowRole: "dispatch",
  });
  for (const last of [Option.none(), Option.some({}), Option.some(builder)]) {
    assert.deepEqual(unreadStep(last), { workflowRole: "reviewer" });
  }
  assert.isTrue(readOnlyStep(reviewer));
  assert.isFalse(readOnlyStep(builder));
  assert.isFalse(readOnlyStep({}));
});

// Under their real names: a tool every role has, one only a builder has, one that acts with the
// server's sign-in, and one no list names yet, as a tool added later.
const probe = (name: string) =>
  Tool.make(name, {
    description: `Probe ${name}.`,
    success: Schema.Struct({ ok: Schema.Boolean }),
  });
const probes = [
  "delegate_task",
  "orchestrator_capabilities",
  "pull_request_merge",
  "t3_a_tool_added_later",
] as const;
const ProbeToolkit = Toolkit.make(...probes.map(probe));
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
                delegate_task: ok,
                orchestrator_capabilities: ok,
                pull_request_merge: ok,
                t3_a_tool_added_later: ok,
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
          listed: [...probes],
          called: [true, true, true, true],
          throughToolCall: [true, true, true, true],
        });
        expect(yield* outcomes("builder")).toEqual({
          listed: ["delegate_task", "orchestrator_capabilities"],
          called: [true, true, false, false],
          throughToolCall: [true, true, false, false],
        });
        for (const role of ["reviewer", "dispatch"]) {
          expect(yield* outcomes(role), role).toEqual({
            listed: ["orchestrator_capabilities"],
            called: [false, true, false, false],
            throughToolCall: [false, true, false, false],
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
