import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, type WorkflowRun } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import * as McpBridge from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { workflowCommand } from "./workflow.ts";

/** The label of each MCP session the CLI opened, in order. */
const sessionLabels: Array<string> = [];

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: (input) =>
        Effect.map(
          DateTime.now,
          (expiresAt) => (
            sessionLabels.push(input.label),
            {
              sessionId: AuthSessionId.make("test-session"),
              token: "synthetic-token",
              expiresAt,
            }
          ),
        ),
      revokeSession: () => Effect.succeed(true),
    }),
  };
});

const makeRun = (status: WorkflowRun["status"]): WorkflowRun => ({
  runId: "run-1",
  workflow: "review",
  version: 1,
  title: "review pr-1",
  status,
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
  endedAt: ["running", "waiting", "paused"].includes(status) ? null : "2026-11-20T00:00:00.000Z",
});

/** Runs `t3 workflow <args>` against a live-looking server whose t3_workflow is `call`. */
const runCli = (
  args: ReadonlyArray<string>,
  call: McpBridge.McpToolSession["call"] = () => Effect.die("no tool call expected"),
  env: NodeJS.ProcessEnv = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-cli-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<Readonly<Record<string, unknown>>> = [];
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool, input) => {
          calls.push(input);
          return call(tool, input);
        },
      }),
    );
    const error = yield* Command.runWith(workflowCommand, { version: "0.0.0" })([
      ...args,
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.flip,
      Effect.orElseSucceed(() => undefined),
    );
    return { error, calls, errors: yield* TestConsole.errorLines };
  }).pipe(
    Effect.scoped,
    // Not this process's own: a test run inside an agent's thread would answer as that thread.
    Effect.provideService(HostProcess.Environment, env),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

/** Answers each action with the run in `status`, as the server does. */
const serving =
  (status: WorkflowRun["status"]): McpBridge.McpToolSession["call"] =>
  () =>
    Effect.succeed({ structuredContent: { run: makeRun(status), steps: [] } });

it.effect("cancel sends --reason, and steers nothing when the run cannot take it", () =>
  Effect.gen(function* () {
    const cancelled = yield* runCli(
      ["cancel", "run-1", "--reason", "superseded"],
      serving("running"),
    );
    assert.deepStrictEqual(cancelled.calls.at(-1), {
      action: "cancel",
      runId: "run-1",
      reason: "superseded",
    });

    for (const [command, status, said] of [
      ["cancel", "completed", "Run run-1 is completed; nothing to cancel."],
      ["resume", "waiting", "Run run-1 is waiting; nothing to resume."],
      ["resume", "cancelled", "Run run-1 is cancelled; nothing to resume."],
    ] as const) {
      const { error, calls, errors } = yield* runCli([command, "run-1"], serving(status));
      assert.isUndefined(error, command);
      assert.deepStrictEqual(
        calls.map((input) => input.action),
        ["read"],
      );
      assert.include(errors, said);
    }
  }),
);

it.effect("list pages with --limit and --before, and says on stderr when more runs follow", () =>
  Effect.gen(function* () {
    const page =
      (more: boolean): McpBridge.McpToolSession["call"] =>
      () =>
        Effect.succeed({ structuredContent: { runs: [makeRun("completed")], more } });
    // Stderr is kept across calls in a test, so the quiet last page goes first.
    const last = yield* runCli(["list", "--limit", "1", "--before", "run-0"], page(false));
    assert.isUndefined(last.error);
    assert.deepStrictEqual(last.calls, [{ action: "list", limit: 1, before: "run-0" }]);
    assert.deepStrictEqual(last.errors, []);

    const first = yield* runCli(["list", "--limit", "1"], page(true));
    assert.deepStrictEqual(first.calls, [{ action: "list", limit: 1 }]);
    assert.include(first.errors, "More runs follow: pass --before run-1 for the next page.");
  }),
);

it.effect("show reads a run in its workflow's words, and --all and --json keep the names", () =>
  Effect.gen(function* () {
    const step = (name: string, fields: Record<string, unknown>) => ({
      name,
      kind: "step",
      status: "completed",
      attempts: 1,
      detail: null,
      threadId: null,
      environmentId: null,
      result: null,
      said: null,
      startedAt: "2026-11-20T00:00:00.000Z",
      endedAt: "2026-11-20T00:00:01.000Z",
      ...fields,
    });
    const steps = [
      step("project", { bookkeeping: true }),
      // Bookkeeping under way and not yet stuck stays out too, as the apps leave it out.
      step("ci/0/wait", {
        kind: "sleep",
        status: "running",
        endedAt: null,
        title: "Waiting for CI",
        bookkeeping: true,
        detail: "2099-01-01T00:00:00.000Z",
      }),
      step("review/1/kimi", {
        kind: "agent",
        title: "Kimi is reviewing",
        outcome: "Kimi asked for 1 change",
        points: ["a.ts:3: cut the title short"],
        group: "Round 1",
      }),
      step("fix/1", {
        kind: "agent",
        status: "running",
        endedAt: null,
        group: "Round 1",
        task: "Fix what the reviewers found (1 point)",
        taskPoints: ["Kimi: a.ts:3: cut the title short"],
      }),
    ];
    const answer: McpBridge.McpToolSession["call"] = () =>
      Effect.succeed({ structuredContent: { run: makeRun("running"), steps } });
    const shown = (lines: ReadonlyArray<unknown>) =>
      lines.filter((line): line is string => typeof line === "string" && line.startsWith("  "));

    yield* runCli(["show", "run-1"], answer);
    assert.deepStrictEqual(shown(yield* TestConsole.logLines), [
      "  Round 1",
      "  completed  agent  Kimi asked for 1 change  [review/1/kimi]",
      "             - a.ts:3: cut the title short",
      "  running    agent  Fix 1  [fix/1]",
      "             asked to: Fix what the reviewers found (1 point)",
      "             - Kimi: a.ts:3: cut the title short",
      "  (2 bookkeeping steps not shown: pass --all)",
    ]);
    const before = (yield* TestConsole.logLines).length;
    yield* runCli(["show", "run-1", "--all"], answer);
    assert.deepStrictEqual(shown((yield* TestConsole.logLines).slice(before)), [
      "  completed  step   Project  [project]",
      "  running    sleep  Waiting for CI  [ci/0/wait]  2099-01-01T00:00:00.000Z",
      "  Round 1",
      "  completed  agent  Kimi asked for 1 change  [review/1/kimi]",
      "             - a.ts:3: cut the title short",
      "  running    agent  Fix 1  [fix/1]",
      "             asked to: Fix what the reviewers found (1 point)",
      "             - Kimi: a.ts:3: cut the title short",
    ]);
    const plain = (yield* TestConsole.logLines).length;
    yield* runCli(["show", "run-1", "--json"], answer);
    const json = (yield* TestConsole.logLines).slice(plain).join("\n");
    assert.include(json, '"name":"review/1/kimi"');
    assert.include(json, '"title":"Kimi is reviewing"');

    // A finished run's result: its fields only with --all; words only when no outcome says it.
    const finished = (detail: string | null, result: WorkflowRun["result"]) =>
      (() =>
        Effect.succeed({
          structuredContent: { run: { ...makeRun("completed"), detail, result }, steps: [] },
        })) satisfies McpBridge.McpToolSession["call"];
    const lines = function* (args: ReadonlyArray<string>, call: McpBridge.McpToolSession["call"]) {
      const from = (yield* TestConsole.logLines).length;
      yield* runCli(args, call);
      return (yield* TestConsole.logLines).slice(from).filter((line) => typeof line === "string");
    };
    const merged = finished("Merged owner/repo#7", { pr: "owner/repo#7", merged: true });
    assert.notInclude((yield* lines(["show", "run-1"], merged)).join("\n"), '"merged"');
    assert.include((yield* lines(["show", "run-1", "--all"], merged)).join("\n"), '"merged"');
    assert.include(
      yield* lines(["show", "run-1"], finished(null, "Sent the digest")),
      "Sent the digest",
    );
    // Words from a workflow are one plain line, cut short, as the apps show them.
    const long = yield* lines(
      ["show", "run-1"],
      finished(null, `Sent\u202e it\nand ${"more ".repeat(60)}`),
    );
    const said = long.find((line) => line.startsWith("Sent"));
    assert.isDefined(said);
    assert.isTrue(said!.startsWith("Sent it and more"));
    assert.isAtMost(Array.from(said!).length, 200);
    assert.notInclude(long.join("\n"), "\u202e");
  }),
);
