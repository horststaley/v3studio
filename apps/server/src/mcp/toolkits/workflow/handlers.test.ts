import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { STUDIO_CHANGE_WORKFLOW, STUDIO_WORKFLOW } from "@t3tools/contracts/studio";
import type { WorkflowHook, WorkflowRun } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as WorkflowHandlers from "./handlers.ts";
import { WorkflowToolkit } from "./tools.ts";

const fullAccess = { sessionId: "session-1", label: "t3 CLI", access: "full-access" } as const;
const supervised = { sessionId: "session-2", label: "Bot", access: "approval-required" } as const;

const handlersWith = (
  workflows: Partial<Workflows.Workflows["Service"]>,
  scope: Partial<McpInvocationContext.McpInvocationScope> = {},
) =>
  McpToolAccess.HandlersLayer.layer(WorkflowHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeCrypto.layer,
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:workflow"),
          requestNamespace: "client:workflow",
          thread: undefined,
          client: fullAccess,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
          ...scope,
        }),
        Layer.succeed(
          Workflows.Workflows,
          Workflows.Workflows.of({ ...Workflows.disabled, ...workflows }),
        ),
      ),
    ),
  );

type WorkflowCallInput = { readonly [key: string]: Schema.Json };

const makeRun = (runId: string): WorkflowRun => ({
  runId,
  workflow: "review",
  version: 1,
  title: runId,
  status: "completed",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
  endedAt: "2026-11-20T00:00:00.000Z",
});

const emptyRun = { run: makeRun("run-1"), steps: [], references: [], questions: [] };
const call = (input: WorkflowCallInput) =>
  Effect.gen(function* () {
    const toolkit = yield* WorkflowToolkit;
    return yield* toolkit.handle("t3_workflow", input).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  });

const changes: ReadonlyArray<WorkflowCallInput> = [
  { action: "start", workflow: "release", idempotencyKey: "trial" },
  { action: "signal", runId: "run-1", wait: "review", value: { choice: "yes" } },
  { action: "resume", runId: "run-1" },
  { action: "cancel", runId: "run-1" },
  { action: "withdraw", runId: "run-1", wait: "review" },
  { action: "store_set", key: "switch", value: true },
  { action: "store_delete", key: "switch" },
];

it.effect("a caller below the broadest mode reads runs but does not start or change them", () =>
  Effect.gen(function* () {
    const reached: Array<string> = [];
    const reach = (name: string) => () => Effect.sync(() => void reached.push(name));
    const results = yield* Effect.forEach(
      [...changes, { action: "list" as const }, { action: "questions" as const }],
      call,
    ).pipe(
      Effect.provide(
        handlersWith(
          {
            start: () =>
              Effect.sync(() => (reached.push("start"), { runId: "run-1", created: true })),
            signal: () => Effect.sync(() => (reached.push("signal"), "delivered" as const)),
            resume: reach("resume"),
            cancel: reach("cancel"),
            withdraw: () => Effect.sync(() => (reached.push("withdraw"), "withdrawn" as const)),
            storeSet: reach("storeSet"),
            storeDelete: reach("storeDelete"),
            list: () => Effect.succeed([]),
            questions: Effect.succeed([]),
          },
          { client: supervised },
        ),
      ),
    );
    for (const result of results.slice(0, changes.length)) {
      expect(result).toMatchObject({ code: "capability_denied" });
    }
    expect(reached).toEqual([]);
    expect(results.slice(changes.length)).toEqual([{ runs: [] }, { questions: [] }]);
  }),
);

it.effect("hook paths go only to a caller at the broadest mode", () =>
  Effect.gen(function* () {
    const hooks: ReadonlyArray<WorkflowHook> = [
      { workflow: "release", name: "push", path: "/api/hooks/wf-release.push/token" },
    ];
    const read = (client: McpInvocationContext.McpClientCaller) =>
      call({ action: "hooks" }).pipe(
        Effect.provide(handlersWith({ hooks: Effect.succeed(hooks) }, { client })),
      );
    expect(yield* read(fullAccess)).toEqual({ hooks });
    const refused = yield* read(supervised);
    expect(refused).toMatchObject({ code: "capability_denied" });
    expect(JSON.stringify(refused)).not.toContain("token");
  }),
);

it.effect("under an administrator's ceiling, a caller at the ceiling starts runs", () =>
  Effect.gen(function* () {
    const start: WorkflowCallInput = {
      action: "start",
      workflow: "release",
      idempotencyKey: "trial",
    };
    const started: Array<string> = [];
    const workflows = {
      start: (name: string) =>
        Effect.sync(() => (started.push(name), { runId: "run-1", created: true })),
      get: () => Effect.succeed(emptyRun),
    };
    const narrowedTo = (runtimeMode: "auto" | "approval-required") => ({
      runtimeModeCeiling: "auto" as const,
      client: { ...fullAccess, narrowedTo: { runtimeMode, interactionMode: "default" as const } },
    });
    expect(
      yield* call(start).pipe(Effect.provide(handlersWith(workflows, narrowedTo("auto")))),
    ).toEqual(emptyRun);
    expect(started).toEqual(["release"]);
    expect(
      yield* call(start).pipe(
        Effect.provide(handlersWith(workflows, narrowedTo("approval-required"))),
      ),
    ).toMatchObject({ code: "capability_denied" });
    expect(started).toEqual(["release"]);
  }),
);

it.effect("nobody starts the Studio chat's workflows from outside, whatever their mode", () =>
  Effect.gen(function* () {
    const started: Array<string> = [];
    const workflows = {
      start: (name: string) =>
        Effect.sync(() => (started.push(name), { runId: "run-1", created: true })),
      get: () => Effect.succeed(emptyRun),
    };
    for (const workflow of [STUDIO_WORKFLOW, STUDIO_CHANGE_WORKFLOW]) {
      const refusal = {
        message: `Only the Studio chat starts ${workflow}. Open it from the top of Settings.`,
      };
      expect(
        yield* call({
          action: "start",
          workflow,
          idempotencyKey: "mine",
          input: { chat: "thread:builder" },
        }).pipe(Effect.provide(handlersWith(workflows, { client: fullAccess }))),
      ).toMatchObject({ code: "invalid_request", ...refusal });
      const byHand = Workflows.startByHand(
        Workflows.Workflows.of({ ...Workflows.disabled, ...workflows }),
        { workflow, idempotencyKey: "mine" },
      );
      expect(yield* Effect.flip(byHand)).toMatchObject(refusal);
    }
    expect(started).toEqual([]);
  }),
);

it.effect(
  "the server refuses a thread's call, so no answer sent through the tool lacks a client",
  () =>
    Effect.gen(function* () {
      const named: Array<string | undefined> = [];
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:workflow"),
        requestNamespace: "client:workflow",
        thread: undefined,
        client: fullAccess,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      };
      const thread = {
        threadId: ThreadId.make("thread:triage"),
        providerSessionId: "provider:triage",
        providerInstanceId: ProviderInstanceId.make("codex"),
      };
      const result = yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const answer = (invocation: McpInvocationContext.McpInvocationScope) =>
          server
            .callTool({
              name: "t3_workflow",
              arguments: {
                action: "signal",
                runId: "run-1",
                wait: "review",
                value: { choice: "Yes" },
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(
                McpSchema.McpServerClient,
                McpSchema.McpServerClient.of({
                  clientId: 1,
                  protocolVersion: "2025-06-18",
                  clientCapabilities: {},
                  clientInfo: { name: "workflow-test", version: "1" },
                  initializePayload: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "workflow-test", version: "1" },
                  },
                  getClient: Effect.die("unused"),
                }),
              ),
            );
        // A full-access thread with every capability, and with or without a client beside it.
        const refusals = yield* Effect.forEach(
          [
            { ...scope, client: undefined, thread },
            { ...scope, thread },
          ],
          (invocation) => answer(invocation).pipe(Effect.flip),
        );
        const sent = yield* answer(scope);
        return { refusals: refusals.map((error) => error.message), sent: sent.isError };
      }).pipe(
        Effect.provide(
          McpHttpServer.toolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
            Layer.provide(
              Layer.succeed(
                Workflows.Workflows,
                Workflows.Workflows.of({
                  ...Workflows.disabled,
                  signal: (_address, _value, options) =>
                    Effect.sync(() => (named.push(options.answeredBy), "delivered" as const)),
                }),
              ),
            ),
          ),
        ),
      );
      expect(result.refusals).toEqual([
        "Tool 't3_workflow' not found",
        "Tool 't3_workflow' not found",
      ]);
      expect(result.sent).toBe(false);
      expect(named).toEqual(["t3 CLI"]);
    }),
);

it.effect(
  "an answer sent by the CLI or another MCP client records no session, whatever the request names",
  () =>
    Effect.gen(function* () {
      const sent: Array<unknown> = [];
      const workflows = {
        signal: (_address, value, options) =>
          Effect.sync(() => (sent.push({ value, options }), "delivered" as const)),
      } satisfies Partial<Workflows.Workflows["Service"]>;
      const claimed = { answeredBySession: "session-laptop" };
      for (const label of ["t3 workflow signal", "Claude Desktop"]) {
        yield* call({
          action: "signal",
          runId: "run-1",
          wait: "review",
          signalId: label,
          value: { choice: "yes", ...claimed },
          ...claimed,
        }).pipe(Effect.provide(handlersWith(workflows, { client: { ...fullAccess, label } })));
      }
      // The client's own MCP session is its credential, not a signed-in app's.
      expect(sent).toEqual(
        ["t3 workflow signal", "Claude Desktop"].map((label) => ({
          value: { choice: "yes", ...claimed },
          options: { id: label, answeredBy: label },
        })),
      );
    }),
);

it.effect("a paged list asks for one run more than its limit to say whether more follow", () =>
  Effect.gen(function* () {
    const asked: Array<unknown> = [];
    const runs = ["r1", "r2", "r3"].map(makeRun);
    const workflows = {
      list: (filter?: { readonly limit?: number }) =>
        Effect.sync(() => (asked.push(filter), runs.slice(0, filter?.limit))),
    };
    const listed = (input: WorkflowCallInput) =>
      call({ action: "list", ...input }).pipe(Effect.provide(handlersWith(workflows)));
    expect(yield* listed({ limit: 2 })).toEqual({ runs: runs.slice(0, 2), more: true });
    expect(yield* listed({ limit: 3, before: "r0" })).toEqual({ runs, more: false });
    expect(yield* listed({})).toEqual({ runs });
    expect(asked).toEqual([{ limit: 3 }, { limit: 4, before: "r0" }, {}]);
  }),
);

it.effect("a project's dispatcher reads, resumes and cancels its own project's runs alone", () =>
  Effect.gen(function* () {
    const about = (runId: string, kind: string, projectId: string): WorkflowRun => ({
      ...makeRun(runId),
      subject: { kind, key: runId, address: { projectId }, title: "", url: null },
    });
    const OWN = "project:mcp-test";
    const answered = (name: string, session?: string) => ({
      name,
      kind: "ask" as const,
      status: "completed" as const,
      attempts: 1,
      detail: null,
      threadId: null,
      environmentId: null,
      said: null,
      result: {
        choice: "Go on",
        reason: `Typed in ${name}`,
        note: `Typed in ${name}`,
        ...(session === undefined ? {} : { answeredBySession: session }),
      },
      outcome: `Answered: Typed in ${name}`,
      points: [`The answer: Typed in ${name}`],
      startedAt: "2026-11-20T00:00:00.000Z",
      endedAt: "2026-11-20T00:00:00.000Z",
    });
    /** What a dispatcher gets of the two: no word of an answer no signed-in app sent. */
    const told = [
      { name: "cli", result: { choice: "Go on" } },
      { name: "long", result: null },
      { name: "withdrawn", detail: "withdrawn", result: null },
      {
        name: "app",
        result: { choice: "Go on", reason: "Typed in app", answeredBySession: "s-1" },
        outcome: "Answered: Typed in app",
        points: ["The answer: Typed in app"],
      },
    ];
    const others = Array.from({ length: 500 }, (_, at) =>
      about(`other-${at}`, "issue", "project:another"),
    );
    const older = [
      about("ticket", "issue", OWN),
      about("wake-up", "thread", OWN),
      makeRun("no-subject"),
      about("pull", "pull_request", OWN),
      about("ticket-2", "issue", OWN),
    ];
    const done: Array<ReadonlyArray<string | undefined>> = [];
    const never = () => Effect.die("not a dispatcher's");
    const layer = handlersWith(
      {
        list: (filter?: { readonly before?: string }) =>
          Effect.succeed(filter?.before === "other-499" ? older : others),
        get: (runId: string) => {
          const run = [...others, ...older].find((one) => one.runId === runId)!;
          return Effect.succeed({
            ...emptyRun,
            run,
            steps: [
              answered("cli"),
              // One too long to keep whole is kept as its JSON cut short.
              { ...answered("cli"), name: "long", result: '{"reason":"Typed in cli…' },
              {
                ...answered("cli"),
                name: "withdrawn",
                detail: "withdrawn by cli: Typed in cli",
                result: { withdrawn: { by: "cli", reason: "Typed in cli" } },
              },
              answered("app", "s-1"),
            ],
          });
        },
        questions: Effect.succeed(
          ["other-1", "ticket"].map((runId) => ({
            runId,
            name: "merge",
            request: {},
            askedAt: "2026-11-20T00:00:00.000Z",
            thread: null,
          })),
        ),
        resume: (runId: string) => Effect.sync(() => void done.push(["resume", runId])),
        cancel: (runId: string, reason?: string) =>
          Effect.sync(() => void done.push(["cancel", runId, reason])),
        start: never,
        signal: never,
        withdraw: never,
        stored: never,
        storeSet: never,
        storeDelete: never,
        hooks: Effect.die("not a dispatcher's"),
      },
      {
        client: undefined,
        thread: {
          threadId: ThreadId.make("thread-dispatcher"),
          providerSessionId: "session-dispatcher",
          providerInstanceId: ProviderInstanceId.make("codex"),
          subagent: false,
          workflowRole: "dispatcher",
        },
      },
    );
    const run = (input: WorkflowCallInput) => call(input).pipe(Effect.provide(layer));
    const ids = (listed: unknown) =>
      (listed as { readonly runs: ReadonlyArray<WorkflowRun> }).runs.map((one) => one.runId);

    // Behind a page of other projects' runs too.
    expect(ids(yield* run({ action: "list" }))).toEqual(["ticket", "wake-up", "ticket-2"]);
    const paged = yield* run({ action: "list", limit: 2 });
    expect(ids(paged)).toEqual(["ticket", "wake-up"]);
    expect(paged).toMatchObject({ more: true });
    expect(yield* run({ action: "questions" })).toMatchObject({ questions: [{ runId: "ticket" }] });
    const read = yield* run({ action: "read", runId: "ticket" });
    expect(read).toMatchObject({ run: { runId: "ticket" }, steps: told });
    const resumed = yield* run({ action: "resume", runId: "ticket" });
    expect(resumed).toMatchObject({ steps: told });
    expect(JSON.stringify([read, resumed])).not.toContain("Typed in cli");
    yield* run({ action: "cancel", runId: "ticket", reason: "The ticket changed" });
    yield* run({ action: "cancel", runId: "wake-up" });
    const expected = [
      ["resume", "ticket"],
      ["cancel", "ticket", "Its project's dispatcher cancelled it: The ticket changed"],
      ["cancel", "wake-up", "Its project's dispatcher cancelled it"],
    ];
    expect(done).toEqual(expected);

    for (const action of ["read", "resume", "cancel"]) {
      for (const runId of ["other-1", "no-subject", "pull"]) {
        expect(yield* run({ action, runId }), `${action} ${runId}`).toMatchObject({
          code: "invalid_request",
        });
      }
    }
    // Starting is held to the owner's Yes in `t3_dispatch`, and answering is the owner's.
    for (const input of [
      { action: "start", workflow: "loop-ticket", idempotencyKey: "mine", input: {} },
      { action: "signal", runId: "ticket", wait: "merge", value: { choice: "Yes" } },
      { action: "withdraw", runId: "ticket", wait: "merge" },
      { action: "store" },
      { action: "store_set", key: "loop/", value: 1 },
      { action: "store_delete", key: "loop/" },
      { action: "hooks" },
    ]) {
      expect(yield* run(input), input.action).toMatchObject({ code: "invalid_request" });
    }
    expect(done).toEqual(expected);
  }),
);

it.effect("gives a dispatcher its own project's proofs, by a run that names it", () =>
  Effect.gen(function* () {
    const OWN = "project:mcp-test";
    const started: Array<unknown> = [];
    const run = (runId: string, projectId: string): WorkflowRun => ({
      ...makeRun(runId),
      subject: { kind: "issue", key: runId, address: { projectId }, title: "", url: null },
    });
    const look: WorkflowRun = {
      ...run("look", OWN),
      subject: { kind: "thread", key: "t", address: { projectId: OWN }, title: "", url: null },
      result: { text: "1 proof", credits: "no", proofs: [] },
    };
    const workflows = {
      get: (runId: string) =>
        Effect.succeed({
          ...emptyRun,
          run: [run("ticket", OWN), run("other", "project:another"), look].find(
            (one) => one.runId === runId,
          )!,
        }),
      start: (workflow: string, input: unknown, options?: { readonly subject?: unknown }) =>
        Effect.sync(() => {
          started.push([workflow, input, options?.subject]);
          return { runId: "look", created: true };
        }),
      waitFor: () => Effect.succeed(look),
    };
    const dispatcher = handlersWith(workflows as Partial<Workflows.Workflows["Service"]>, {
      client: undefined,
      thread: {
        threadId: ThreadId.make("thread-dispatcher"),
        providerSessionId: "session-dispatcher",
        providerInstanceId: ProviderInstanceId.make("codex"),
        subagent: false,
        workflowRole: "dispatcher",
      },
    });
    const ask = (input: WorkflowCallInput) => call(input).pipe(Effect.provide(dispatcher));
    const subject = expect.objectContaining({
      address: { threadId: "thread-dispatcher", projectId: OWN },
    });

    expect(yield* ask({ action: "proofs" })).toEqual({ run: look });
    expect(yield* ask({ action: "proofs", runId: "ticket" })).toEqual({ run: look });
    const looks = [
      ["loop-dispatcher-proofs", { projectId: OWN }, subject],
      ["loop-dispatcher-proofs", { projectId: OWN, runId: "ticket" }, subject],
    ];
    expect(started).toEqual(looks);
    // Another project's run is refused; no parameter names a project.
    expect(yield* ask({ action: "proofs", runId: "other" })).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("not one of your project's"),
    });
    expect(started).toEqual(looks);
    // Anyone else has the run itself.
    expect(
      yield* call({ action: "proofs" }).pipe(
        Effect.provide(handlersWith(workflows as Partial<Workflows.Workflows["Service"]>)),
      ),
    ).toMatchObject({ code: "invalid_request" });
    expect(started).toEqual(looks);
  }),
);
