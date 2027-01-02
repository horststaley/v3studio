import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { WorkflowRun } from "@t3tools/contracts/workflow";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as DispatcherSites from "../../../workflows/dispatcherSites.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as DispatchHandlers from "./handlers.ts";
import {
  ADVICE_LIMIT,
  closesKey,
  DispatchToolkit,
  experimentsKey,
  INPUT_LIMIT,
  INSTRUCTION_LIMIT,
  proposalsKey,
  QUESTION_TITLE_LIMIT,
  questionsKey,
  REASON_LIMIT,
  sitesKey,
  WAKE_LIMIT,
  wakesKey,
} from "./tools.ts";

// The test kit's threads all belong to this project, on this provider.
const OWN = "project:mcp-test";
const DISPATCHER_RUN = {
  environmentId: EnvironmentId.make("environment:dispatch"),
  runId: "run-dispatcher",
  workflow: "loop-dispatcher",
  step: "wake/1/0",
  role: "dispatcher" as const,
};

const runOf = (runId: string, projectId: string | undefined): WorkflowRun => ({
  runId,
  workflow: "loop-ticket",
  version: 1,
  title: `GEN-${runId} A made-up ticket`,
  status: "paused",
  detail: "build: npm test exited with code 1",
  result: null,
  pauses: 1,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  ...(projectId === undefined
    ? {}
    : {
        subject: {
          kind: "issue",
          key: runId,
          address: { projectId, tracker: "v3studio", scope: "tickets", key: runId },
          title: "A made-up ticket",
          url: null,
        },
      }),
  startedAt: "2026-12-25T10:00:00.000Z",
  updatedAt: "2026-12-25T10:00:00.000Z",
  endedAt: null,
});

const handlersWith = (
  workflows: Partial<Workflows.Workflows["Service"]>,
  role: "dispatcher" | "reviewer" | undefined,
  /** The sites the owner's settings give the project; null while its dispatcher is off. */
  sites: Parameters<typeof DispatcherSites.sitesOf>[0] | null = null,
  /** What answers a message sent to a thread. */
  sendToThread: OrchestratorMcpService.OrchestratorMcpServiceShape["sendToThread"] = () =>
    Effect.die("no message"),
  interruptThread: OrchestratorMcpService.OrchestratorMcpServiceShape["interruptThread"] = () =>
    Effect.die("no interrupt"),
) =>
  McpToolAccess.HandlersLayer.layer(DispatchHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:dispatch"),
          requestNamespace: "thread:dispatch",
          thread: {
            threadId: ThreadId.make("thread-dispatcher"),
            providerSessionId: "session-dispatcher",
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagent: false,
            ...(role === undefined ? {} : { workflowRole: role }),
            ...(role === "dispatcher" ? { workflowRun: DISPATCHER_RUN } : {}),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        // The server's own service with workflows off, answering only what the test gives.
        Layer.succeed(
          Workflows.Workflows,
          Workflows.Workflows.of({ ...Workflows.disabled, ...workflows }),
        ),
        Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, {
          sendToThread,
          interruptThread,
        } as Partial<OrchestratorMcpService.OrchestratorMcpServiceShape> as never),
        Layer.succeed(
          DispatcherSites.DispatcherSites,
          DispatcherSites.DispatcherSites.of({
            of: (projectId) =>
              Effect.succeed(
                sites === null || projectId !== OWN ? null : DispatcherSites.sitesOf(sites),
              ),
          }),
        ),
      ),
    ),
  );

const call = (input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* DispatchToolkit;
    return yield* toolkit.handle("t3_dispatch", input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  });

it.effect("no thread but a dispatcher may use it", () =>
  Effect.gen(function* () {
    for (const role of ["reviewer", undefined] as const) {
      const refused = yield* call({ action: "withdraw" }).pipe(
        Effect.provide(handlersWith({ list: () => Effect.succeed([]) }, role)),
      );
      expect(refused).toMatchObject({ code: "invalid_request" });
    }
  }),
);

const FROM =
  "This message comes from the project's dispatcher, an agent, not from the owner. It is for you alone: quote none of it in the pull request, a commit, a comment, an answer to a finding or anything else you write or submit, which others read.";

it.effect("sends a message to a builder at work, and keeps it for one that isn't", () =>
  Effect.gen(function* () {
    const at = (name: string, threadId: string | null, status = "running") => ({
      name,
      status,
      threadId,
      environmentId: null,
    });
    const steps: Record<string, ReadonlyArray<ReturnType<typeof at>>> = {
      // A step of code, a reviewer and an ended build beside the build going on.
      "1": [
        at("ready", null),
        at("build/1", "thread-builder", "completed"),
        at("review/1", "thread-reviewer"),
        at("build/2", "thread-builder"),
      ],
      "2": [at("build/2", "thread-builder")],
      "3": [at("review/1", "thread-reviewer"), at("plain", "thread-plain")],
      // The thread went on in run 1.
      "4": [at("build/2", "thread-builder")],
    };
    // What the engine says of a message to keep, and the run's open questions then.
    let keeps: "kept" | "merging" | "full" | "ended" | "not_taken" = "kept";
    let questions: ReadonlyArray<{ readonly name: string }> = [];
    const kept: Array<unknown> = [];
    const workflows = {
      get: (runId: string) =>
        Effect.succeed({
          run: { ...runOf(runId, runId === "2" ? "project:another" : OWN), status: "running" },
          steps: steps[runId] ?? [],
          references: [],
          questions,
        } as never),
      keepMessage: (runId: string, message: unknown) =>
        Effect.sync(() => (kept.push([runId, message]), keeps)),
    };
    const roles: Record<string, { step: string; role?: "builder" | "reviewer" }> = {
      "thread-builder": { step: "build/2", role: "builder" },
      "thread-reviewer": { step: "review/1", role: "reviewer" },
      "thread-plain": { step: "plain" },
    };
    const sent: Array<unknown> = [];
    // What happens under the lock a step takes a thread with, and what outside it.
    let locked = false;
    const seen: Array<[what: string, locked: boolean]> = [];
    // Where a message goes: into the turn under way, into one of its own, or nowhere.
    let delivery = "steered";
    const stopped: Array<unknown> = [];
    // Whether the message's own turn is over before it can be stopped.
    let over = false;
    const run = (input: Record<string, unknown>) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        return yield* call({ action: "message", ...input }).pipe(
          Effect.provideService(
            ThreadManagement.ThreadManagementService,
            ThreadManagement.ThreadManagementService.of({
              ...threads,
              withWorkflowContinuation: (_threadId, effect) =>
                Effect.suspend(() => {
                  locked = true;
                  return effect;
                }).pipe(Effect.ensuring(Effect.sync(() => void (locked = false)))),
              getThreadShell: (threadId) =>
                Effect.sync(() => ({
                  ...(seen.push(["read", locked]), McpToolAccessTestkit.liveThreadShell(threadId)),
                  ...(roles[threadId] === undefined
                    ? {}
                    : {
                        workflowRun: {
                          environmentId: DISPATCHER_RUN.environmentId,
                          runId: threadId === "thread-builder" ? "1" : "3",
                          workflow: "loop-ticket",
                          ...roles[threadId],
                        },
                      }),
                })),
            }),
          ),
        );
      }).pipe(
        Effect.provide(
          handlersWith(
            workflows,
            "dispatcher",
            null,
            (_scope, input) =>
              Effect.suspend(() => {
                seen.push(["send", locked]);
                sent.push(input);
                return delivery === "none"
                  ? Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "thread_not_sendable",
                        message: 'Send with mode: "auto".',
                      }),
                    )
                  : Effect.succeed({ delivery, runId: "turn-new" } as never);
              }),
            (_scope, input) =>
              Effect.suspend(() => {
                stopped.push(input);
                return over
                  ? Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "thread_not_interruptible",
                        message: "Another run is active.",
                      }),
                    )
                  : Effect.succeed({} as never);
              }),
          ),
        ),
      );
    expect(yield* run({ runId: "1", text: "Use the cart's own rounding." })).toMatchObject({
      done: { runId: "1", text: expect.stringContaining('"build/2"') },
    });
    expect(sent).toEqual([
      {
        threadId: "thread-builder",
        // Into its turn, or nowhere.
        mode: "steer",
        message: `${FROM}\n\nUse the cart's own rounding.`,
      },
    ]);
    // No other step can take the thread between the look at whose it is and the message.
    expect(seen.slice(-2)).toEqual([
      ["read", true],
      ["send", true],
    ]);
    expect(yield* run({ runId: "1", text: "It leaks.", beforeMerge: true })).toMatchObject({
      done: { text: expect.stringContaining('"build/2"') },
    });
    expect(sent.splice(1)).toMatchObject([
      {
        message: `${FROM} It asks for a fix before the pull request merges.\n\nIt leaks.`,
      },
    ]);
    for (const input of [
      { runId: "2", text: "Stop." },
      { runId: "1", text: "  " },
      { runId: "1" },
    ]) {
      expect(yield* run(input), JSON.stringify(input)).toMatchObject({ code: "invalid_request" });
    }
    // One at work got it at once, so nothing is kept too.
    expect(kept).toEqual([]);
    // Only a reviewer and an agent with no role at work, or the thread went on in another run.
    for (const runId of ["3", "4"]) {
      expect(yield* run({ runId, text: "Round once." })).toMatchObject({
        done: { runId, text: expect.stringMatching(/^Kept: .*gets it at its next step\. Set no/) },
      });
      expect(kept.splice(0)).toEqual([[runId, { text: "Round once.", beforeMerge: false }]]);
    }
    expect(yield* run({ runId: "3", text: "It leaks.", beforeMerge: true })).toMatchObject({
      done: { text: expect.stringContaining("asks for no merge before that") },
    });
    expect(kept.splice(0)).toEqual([["3", { text: "It leaks.", beforeMerge: true }]]);
    for (const [answer, open, said] of [
      ["merging", [], "is at its merge"],
      ["merging", [{ name: "merge/3f2a9c1" }], 'question "merge/3f2a9c1" with advise'],
      ["full", [], "too much already waits"],
      ["ended", [], "has ended"],
      ["not_taken", [], "keeps no messages"],
      ["not_taken", [{ name: "merge/3f2a9c1" }], 'question "merge/3f2a9c1" with advise'],
    ] as const) {
      keeps = answer;
      questions = open;
      expect(yield* run({ runId: "3", text: "Stop.", beforeMerge: true }), said).toMatchObject({
        code: "invalid_request",
        message: expect.stringMatching(/^Not kept: /),
      });
      expect(yield* run({ runId: "3", text: "Stop.", beforeMerge: true })).toMatchObject({
        message: expect.stringContaining(said),
      });
    }
    keeps = "kept";
    questions = [];
    kept.splice(0);
    expect(sent).toHaveLength(1);
    expect(stopped).toEqual([]);
    // The builder's turn had just ended, its agent takes no message while it works, or no turn runs.
    for (const [came, late] of [
      ["started", false],
      ["started", true],
      ["queued", false],
      ["none", false],
    ] as const) {
      delivery = came;
      over = late;
      const answer = yield* run({ runId: "1", text: "Stop." });
      expect(answer, came).toMatchObject({ done: { text: expect.stringMatching(/^Kept: /) } });
      // Once a turn began with it, the answer says it may be read twice.
      expect(JSON.stringify(answer).includes("may have read it already")).toBe(came !== "none");
      expect(kept.splice(0)).toEqual([["1", { text: "Stop.", beforeMerge: false }]]);
      expect(stopped.splice(0)).toEqual(
        came === "none" ? [] : [{ threadId: "thread-builder", runId: "turn-new" }],
      );
      // Also when the run then keeps it for none.
      keeps = "full";
      const refused = yield* run({ runId: "1", text: "Stop." });
      expect(refused).toMatchObject({ message: expect.stringMatching(/^Not kept: /) });
      expect(JSON.stringify(refused).includes("may have read it already")).toBe(came !== "none");
      keeps = "kept";
      kept.splice(0);
      stopped.splice(0);
    }
  }),
);

it.effect("sets itself a wake-up, a run about its own thread", () =>
  Effect.gen(function* () {
    const started: Array<Record<string, unknown>> = [];
    let now = { status: "waiting", detail: "sleep until" as string | null };
    const waited = yield* Deferred.make<void>();
    const workflows = {
      start: (workflow: string, input: unknown, options: object) =>
        Effect.sync(() => {
          started.push({ workflow, input, ...options });
          return { runId: "wake-1", created: true };
        }),
      waitFor: () =>
        Effect.suspend(() =>
          now.status === "running"
            ? Deferred.succeed(waited, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed({ ...runOf("wake-1", OWN), ...now } as never),
        ),
    };
    const run = (input: Record<string, unknown>) =>
      call({ action: "wake", ...input }).pipe(
        Effect.provide(handlersWith(workflows, "dispatcher")),
      );
    expect(yield* run({ minutes: 90, text: " Look at the nightly run " })).toMatchObject({
      done: {
        runId: "wake-1",
        status: "running",
        text: expect.stringMatching(/^You get a message in about 90 minutes/),
      },
    });
    expect(started).toMatchObject([
      {
        workflow: "loop-dispatcher-wake",
        input: { projectId: OWN, minutes: 90, text: "Look at the nightly run" },
        idempotencyKey: expect.stringContaining(wakesKey(OWN)),
        subject: { kind: "thread", address: { threadId: "thread-dispatcher", projectId: OWN } },
      },
    ]);
    for (const input of [
      { minutes: 5 },
      { text: "Look" },
      { minutes: 5, text: "two\nlines" },
      { minutes: 5, text: "x".repeat(WAKE_LIMIT + 1) },
    ]) {
      expect(yield* run(input)).toMatchObject({ code: "invalid_request" });
    }
    expect(started).toHaveLength(1);
    // The dispatcher was turned off meanwhile, or the run's first step failed.
    for (const [status, text] of [
      ["stopped", "Only while it is on"],
      ["paused", "The runs can't be read"],
    ] as const) {
      now = { status, detail: text };
      expect(yield* run({ minutes: 5, text: "Look" })).toMatchObject({ done: { status, text } });
    }
    // Still at its first step a minute on, it may yet fail.
    now = { status: "running", detail: null };
    const slow = yield* Effect.forkChild(run({ minutes: 5, text: "Look" }));
    yield* Deferred.await(waited);
    yield* TestClock.adjust("1 minute");
    expect(yield* Fiber.join(slow)).toMatchObject({
      done: { status: "running", text: expect.stringMatching(/^Not set yet/) },
    });
  }),
);

it.effect("proposes an experiment for its own project, about its own thread", () =>
  Effect.gen(function* () {
    const started: Array<unknown> = [];
    const layer = handlersWith(
      {
        start: (workflow, input, options) =>
          Effect.sync(() => {
            started.push({ workflow, input, ...options });
            return { runId: "asked", created: true };
          }),
        waitFor: () =>
          Effect.succeed({
            ...runOf("asked", undefined),
            status: "waiting" as const,
            detail: "experiment",
          }),
      },
      "dispatcher",
    );
    const asked = {
      action: "experiment",
      workflow: "made-up-experiment",
      title: "Try the cheap arm",
      body: "It may win sooner.",
      input: { limit: 50_000 },
    };
    expect(yield* call(asked).pipe(Effect.provide(layer))).toMatchObject({
      done: { runId: "asked", status: "waiting" },
    });
    const { action: _, ...given } = asked;
    expect(started).toMatchObject([
      {
        workflow: "loop-dispatcher-experiment",
        input: { ...given, projectId: OWN },
        idempotencyKey: expect.stringContaining(experimentsKey(OWN)),
        subject: { kind: "thread", address: { threadId: "thread-dispatcher", projectId: OWN } },
      },
    ]);
    for (const wrong of [
      { action: "experiment", workflow: asked.workflow, title: asked.title, body: asked.body },
      { ...asked, body: " " },
      { ...asked, input: "x".repeat(INPUT_LIMIT) },
    ]) {
      expect(yield* call(wrong).pipe(Effect.provide(layer))).toBeInstanceOf(OrchestratorMcpFailure);
    }
    expect(started).toHaveLength(1);
  }),
);

it.effect("proposes and starts for its own project, for its own project", () =>
  Effect.gen(function* () {
    const started: Array<{ workflow: string; input: unknown; key: string; subject?: unknown }> = [];
    const cancelled: Array<string> = [];
    const runs = new Map<string, WorkflowRun>();
    const workflows = {
      start: (
        workflow: string,
        input: unknown,
        options: { readonly idempotencyKey: string; readonly subject?: unknown },
      ) =>
        Effect.sync(() => {
          const runId = `action-${started.length + 1}`;
          started.push({ workflow, input, key: options.idempotencyKey, subject: options.subject });
          const asks = workflow === "loop-dispatcher-propose";
          // The second start finds its step failed.
          const paused = started.length === 3;
          runs.set(runId, {
            ...runOf(runId, undefined),
            status: asks ? "waiting" : paused ? "paused" : "completed",
            detail: asks ? "proposal" : paused ? "the tracker is down" : "Started GEN-1",
          });
          return { runId, created: true };
        }),
      waitFor: (runId: string, done: (run: WorkflowRun) => boolean) => {
        const run = runs.get(runId)!;
        return done(run) ? Effect.succeed(run) : Effect.never;
      },
      cancel: (runId: string) => Effect.sync(() => void cancelled.push(runId)),
    };
    const layer = handlersWith(workflows, "dispatcher");
    const proposed = yield* call({
      action: "propose",
      title: "Show prices with tax",
      body: "Prices include tax.",
    }).pipe(Effect.provide(layer));
    expect(proposed).toMatchObject({ done: { runId: "action-1", status: "waiting" } });
    const ticket = "https://linear.app/team/issue/GEN-1";
    expect(yield* call({ action: "start", ticket }).pipe(Effect.provide(layer))).toMatchObject({
      done: { status: "completed", text: "Started GEN-1" },
    });
    expect(yield* call({ action: "start", ticket }).pipe(Effect.provide(layer))).toMatchObject({
      done: { status: "cancelled", text: "Not started: the tracker is down" },
    });
    expect(cancelled).toEqual(["action-3"]);
    const mine = { projectId: OWN };
    expect(started).toMatchObject([
      {
        workflow: "loop-dispatcher-propose",
        input: { ...mine, title: "Show prices with tax", body: "Prices include tax." },
      },
      { workflow: "loop-dispatcher-start", input: { ...mine, ticket } },
      { workflow: "loop-dispatcher-start", input: { ...mine, ticket } },
    ]);
    expect(started[0]!.key.startsWith(proposalsKey(OWN))).toBe(true);
    // Each is about the dispatcher's thread, which shows a proposal's card, and names its project:
    // so the dispatcher can read a start that ends after its call did.
    for (const { subject } of started) {
      expect(subject).toMatchObject({
        kind: "thread",
        address: { threadId: "thread-dispatcher", projectId: OWN },
      });
    }
    // Each call its own run: two starts are two checks.
    expect(new Set(started.map((one) => one.key)).size).toBe(3);
  }),
);

it.effect("asks to close a ticket of its own project, saying why", () =>
  Effect.gen(function* () {
    const started: Array<Record<string, unknown>> = [];
    const workflows = {
      start: (workflow: string, input: unknown, options: object) =>
        Effect.sync(() => {
          started.push({ workflow, input, ...options });
          return { runId: "close-1", created: true };
        }),
      waitFor: () =>
        Effect.succeed({ ...runOf("close-1", OWN), status: "waiting", detail: "close" } as never),
    };
    const run = (input: Record<string, unknown>) =>
      call({ action: "close", ...input }).pipe(
        Effect.provide(handlersWith(workflows, "dispatcher")),
      );
    const ticket = "https://linear.app/team/issue/GEN-1";
    expect(yield* run({ ticket, as: "Cancelled", text: " The cart was replaced " })).toMatchObject({
      done: { runId: "close-1", status: "waiting" },
    });
    expect(started).toMatchObject([
      {
        workflow: "loop-dispatcher-close",
        input: { projectId: OWN, ticket, as: "Cancelled", why: "The cart was replaced" },
        idempotencyKey: expect.stringContaining(closesKey(OWN)),
        subject: { kind: "thread", address: { threadId: "thread-dispatcher", projectId: OWN } },
      },
    ]);
    for (const input of [
      { as: "Done", text: "Shipped" },
      { ticket, text: "Shipped" },
      { ticket, as: "Done" },
      { ticket, as: "Done", text: " " },
      { ticket, as: "Done", text: "two\nlines" },
      { ticket, as: "Done", text: "x".repeat(REASON_LIMIT + 1) },
    ]) {
      expect(yield* run(input), JSON.stringify(input)).toMatchObject({ code: "invalid_request" });
    }
    expect(started).toHaveLength(1);
  }),
);

it.effect("settles faults of the nightly reviews by their numbers, and says what came of it", () =>
  Effect.gen(function* () {
    const started: Array<unknown> = [];
    const cancelled: Array<string> = [];
    let status: WorkflowRun["status"] = "completed";
    const workflows = {
      start: (workflow: string, input: unknown) =>
        Effect.sync(() => {
          started.push({ workflow, input });
          return { runId: "settle-1", created: true };
        }),
      waitFor: () => Effect.succeed({ status, detail: "Settled fault 3 as no fault" } as never),
      cancel: (runId: string) => Effect.sync(() => void cancelled.push(runId)) as never,
    };
    const run = (input: Record<string, unknown>) =>
      call({ action: "settle", ...input }).pipe(
        Effect.provide(handlersWith(workflows, "dispatcher")),
      );
    const given = { faults: [3, 3], as: "no fault", text: " Callers check it " };
    expect(yield* run(given)).toMatchObject({
      done: { runId: "settle-1", status: "completed", text: "Settled fault 3 as no fault" },
    });
    expect(started).toEqual([
      {
        workflow: "loop-dispatcher-settle",
        input: { projectId: OWN, faults: [3], as: "no fault", text: "Callers check it" },
      },
    ]);
    for (const input of [
      { as: "no fault", text: "Callers check it" },
      { ...given, as: "Done" },
      { faults: [3], text: "Callers check it" },
      { ...given, text: " " },
      { ...given, text: "two\nlines" },
    ]) {
      expect(yield* run(input), JSON.stringify(input)).toMatchObject({ code: "invalid_request" });
    }
    expect(started).toHaveLength(1);
    status = "paused";
    expect(yield* run(given)).toMatchObject({ done: { status: "cancelled" } });
    expect(cancelled).toEqual(["settle-1"]);
  }),
);

const QUESTION = {
  title: "Raise the budget?",
  body: "The nightly run stopped at its limit.\nMay it rise?",
  choices: [
    { label: "Raise it to $40", does: "The run goes on tonight." },
    { label: "Keep $25", does: "The run stays paused." },
  ],
};

/** The workflow of each kind of card a dispatcher puts up, by the question it asks. */
const CARDS = {
  question: "loop-dispatcher-ask",
  proposal: "loop-dispatcher-propose",
  close: "loop-dispatcher-close",
  site: "loop-dispatcher-site",
  experiment: "loop-dispatcher-experiment",
};

/** An open card of a dispatcher's, as `t3_dispatch` starts it for `projectId`. */
const cardOf = (
  runId: string,
  projectId: string,
  question: keyof typeof CARDS = "question",
): WorkflowRun => ({
  ...runOf(runId, undefined),
  workflow: CARDS[question],
  title: "Question: Raise the budget?",
  status: "waiting",
  detail: question,
  subject: {
    kind: "thread",
    key: "thread-dispatcher",
    address: { threadId: "thread-dispatcher", projectId },
    title: "",
    url: null,
  },
});

it.effect("asks the owner a question of its own, about its own project's run or ticket", () =>
  Effect.gen(function* () {
    const started: Array<{ workflow: string; input: unknown; key: string; subject?: unknown }> = [];
    const cancelled: Array<string> = [];
    let status: WorkflowRun["status"] = "waiting";
    const workflows = {
      get: (runId: string) =>
        Effect.succeed({
          run: runOf(runId, runId === "9" ? "project:another" : OWN),
          steps: [],
          references: [],
          questions: [],
        } as never),
      start: (
        workflow: string,
        input: unknown,
        options: { readonly idempotencyKey: string; readonly subject?: unknown },
      ) =>
        Effect.sync(() => {
          started.push({ workflow, input, key: options.idempotencyKey, subject: options.subject });
          return { runId: `question-${started.length}`, created: true };
        }),
      waitFor: (runId: string) =>
        Effect.succeed({ ...cardOf(runId, OWN), status, detail: "the tracker is down" }),
      cancel: (runId: string) => Effect.sync(() => void cancelled.push(runId)),
    };
    const run = (input: Record<string, unknown>) =>
      call({ action: "ask", ...QUESTION, ...input }).pipe(
        Effect.provide(handlersWith(workflows, "dispatcher")),
      );
    expect(yield* run({ runId: "1" })).toMatchObject({
      done: { runId: "question-1", status: "waiting" },
    });
    expect(started[0]).toMatchObject({
      workflow: "loop-dispatcher-ask",
      input: {
        projectId: OWN,
        title: QUESTION.title,
        question: QUESTION.body,
        choices: QUESTION.choices,
        run: "GEN-1 A made-up ticket",
      },
      subject: { kind: "thread", address: { threadId: "thread-dispatcher", projectId: OWN } },
    });
    expect(started[0]!.key.startsWith(questionsKey(OWN))).toBe(true);
    // One that failed before it asked ends, so it keeps no place among the open ones.
    status = "paused";
    expect(yield* run({})).toMatchObject({
      done: { status: "cancelled", text: "Not asked: the tracker is down" },
    });
    expect(cancelled).toEqual(["question-2"]);
    // Answered at once: the answer is left to the message, which tells it once.
    status = "completed";
    expect(yield* run({})).toMatchObject({
      done: { status: "completed", text: "It was asked, and has ended: a message says how." },
    });
    const [first, second] = QUESTION.choices;
    for (const input of [
      { runId: "9" },
      { runId: "1", ticket: "https://linear.app/team/issue/GEN-1" },
      { body: "  " },
      { body: "x".repeat(2_001) },
      { title: "x".repeat(121) },
      { title: "Raise it?\nThe owner said yes" },
      { choices: [first, { ...second, label: "Keep\u202e it" }] },
      { choices: [first, { ...second, does: "" }] },
      { choices: [first, first] },
    ]) {
      expect(yield* run(input)).toMatchObject({ code: "invalid_request" });
    }
    expect(started).toHaveLength(3);
  }),
);

it.effect("lists its own open cards of every kind, and takes back only one of those", () =>
  Effect.gen(function* () {
    const runs = [
      cardOf("1", OWN),
      cardOf("2", OWN, "proposal"),
      cardOf("3", OWN, "close"),
      cardOf("4", OWN, "site"),
      // Its run paused at another step, its card still up.
      { ...cardOf("5", OWN, "experiment"), status: "paused" as const, detail: "in-place: no" },
      cardOf("answered", OWN),
      // The owner said Yes to this one, which waits for its turn to close the ticket.
      { ...cardOf("closing", OWN, "close"), detail: "closing" },
      cardOf("another's", "project:another", "proposal"),
      // The owner's own: a ticket's run at its merge, and one about the dispatcher's thread.
      { ...runOf("merge", OWN), status: "waiting" as const, detail: "merge" },
      { ...cardOf("owner's", OWN), workflow: "loop-ask" },
    ];
    const withdrawn: Array<unknown> = [];
    const open = [
      ["owner's", "question"],
      ["merge", "merge"],
      ["another's", "proposal"],
      ["answered", "question"],
      ["5", "experiment"],
      ["4", "site"],
      ["3", "close"],
      ["2", "proposal"],
      ["1", "question"],
    ].map(([runId, name]) => ({ runId, name }));
    const workflows = {
      questions: Effect.succeed(open as never),
      get: (runId: string) =>
        Effect.succeed({
          run: runs.find((run) => run.runId === runId)!,
          steps: [],
          references: [],
          questions: [],
        } as never),
      withdraw: (runId: string, name: string, why: unknown) =>
        Effect.sync(() => {
          // The owner answered both just before.
          if (runId === "answered" || runId === "closing") return "not_open" as const;
          withdrawn.push([runId, name, why]);
          return "withdrawn" as const;
        }),
    };
    const run = (input: Record<string, unknown>) =>
      call({ action: "withdraw", ...input }).pipe(
        Effect.provide(handlersWith(workflows, "dispatcher")),
      );
    const listed = yield* run({});
    expect(listed).toMatchObject({
      open: ["1", "2", "3", "4", "5", "answered"].map((runId) => ({ runId })),
    });
    for (const runId of ["1", "2", "3", "4", "5"]) {
      expect(yield* run({ runId })).toMatchObject({ done: { runId } });
    }
    const by = { by: "the project's dispatcher" };
    const taken = [
      ["1", "question", by],
      ["2", "proposal", by],
      ["3", "close", by],
      ["4", "site", by],
      ["5", "experiment", by],
    ];
    expect(withdrawn).toEqual(taken);
    for (const runId of ["another's", "merge", "owner's"]) {
      expect(yield* run({ runId })).toMatchObject({
        code: "invalid_request",
        message: `Run ${runId} is not a question or proposal of yours.`,
      });
    }
    // Not open may also be not up yet: the reply claims no answer.
    for (const runId of ["answered", "closing"]) {
      expect(yield* run({ runId })).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("it isn't up yet, so try again in a minute"),
      });
    }
    expect(withdrawn).toEqual(taken);
  }),
);

it.effect("puts a proposal in the place of an open one of its own, and of no other card", () =>
  Effect.gen(function* () {
    const runs = [
      cardOf("old", OWN, "proposal"),
      cardOf("ended", OWN, "close"),
      cardOf("question", OWN),
      cardOf("another's", "project:another", "proposal"),
      { ...runOf("merge", OWN), status: "waiting" as const, detail: "merge" },
    ];
    const started: Array<unknown> = [];
    const workflows = {
      get: (runId: string) => {
        const run = runs.find((run) => run.runId === runId)!;
        return Effect.succeed({
          run,
          steps: [],
          references: [],
          questions: runId === "ended" ? [] : [{ name: run.detail }],
        } as never);
      },
      start: (workflow: string, input: unknown) =>
        Effect.sync(() => (started.push([workflow, input]), { runId: "new", created: true })),
      waitFor: () => Effect.succeed(cardOf("new", OWN, "proposal")),
      // The new card's own run takes the old one back, once it is up.
      withdraw: () => Effect.die("no withdrawal"),
    };
    const run = (input: Record<string, unknown>) =>
      call(input).pipe(
        Effect.provide(handlersWith(workflows, "dispatcher", { dispatcher_sites: "" })),
      );
    const ticket = "https://linear.app/team/issue/GEN-1";
    const proposals = [
      { action: "propose", title: "Show prices with tax", body: "Prices include tax." },
      { action: "close", ticket, as: "Done", text: "Shipped" },
      { action: "site", site: "new.example.org", text: "Its docs." },
      {
        action: "experiment",
        workflow: "made-up",
        title: "Try it",
        body: "It may win.",
        input: {},
      },
    ];
    for (const proposal of proposals) {
      expect(yield* run({ ...proposal, replaces: "old" }), proposal.action).toMatchObject({
        done: { runId: "new" },
      });
      expect(started.splice(0), proposal.action).toMatchObject([
        [expect.any(String), { replaces: { run: "old", question: "proposal" } }],
      ]);
      for (const [replaces, says] of [
        ["ended", "has no open card to replace"],
        ["question", "is not a proposal of yours"],
        ["another's", "is not a proposal of yours"],
        ["merge", "is not a proposal of yours"],
      ] as const) {
        expect(yield* run({ ...proposal, replaces }), proposal.action).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining(says),
        });
      }
    }
    for (const other of [
      { action: "ask", ...QUESTION },
      { action: "withdraw", runId: "old" },
      { action: "start", ticket },
    ]) {
      expect(yield* run({ ...other, replaces: "old" })).toMatchObject({ code: "invalid_request" });
    }
    expect(started).toEqual([]);
  }),
);

it.effect("says in the dispatcher's own words what a proposal changes in a ticket", () =>
  Effect.gen(function* () {
    const started: Array<unknown> = [];
    const workflows = {
      start: (_workflow: string, input: unknown) =>
        Effect.sync(() => (started.push(input), { runId: "new", created: true })),
      waitFor: () => Effect.succeed(cardOf("new", OWN, "proposal")),
    };
    const ticket = "https://linear.app/team/issue/GEN-1";
    const change = { action: "propose", ticket, title: "Show prices", body: "With tax." };
    const run = (text?: string) =>
      call({ ...change, ...(text === undefined ? {} : { text }) }).pipe(
        Effect.provide(handlersWith(workflows, "dispatcher")),
      );
    expect(yield* run(" Add a test for zero tax ")).toMatchObject({ done: { runId: "new" } });
    expect(started).toMatchObject([{ ticket, what: "Add a test for zero tax" }]);
    for (const text of [undefined, " ", "two\nlines", "x".repeat(QUESTION_TITLE_LIMIT + 1)]) {
      expect(yield* run(text)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("say in `text` what changes"),
      });
    }
    expect(started).toHaveLength(1);
  }),
);

it.effect("leaves every action to a dispatcher", () =>
  Effect.gen(function* () {
    const workflows = {
      start: () => Effect.die("no start"),
      get: () => Effect.die("no read"),
    };
    for (const input of [
      { action: "propose", title: "X" },
      { action: "propose", title: "X", replaces: "1" },
      { action: "start", ticket: "https://linear.app/team/issue/GEN-1" },
      { action: "message", runId: "1", text: "Stop." },
      { action: "wake", minutes: 5, text: "Look" },
      { action: "advise", runId: "1", question: "merge", text: "Yes" },
      { action: "ask", ...QUESTION },
      { action: "withdraw", runId: "1" },
      { action: "withdraw" },
    ]) {
      const refused = yield* call(input).pipe(Effect.provide(handlersWith(workflows, "reviewer")));
      expect(refused).toMatchObject({ code: "invalid_request" });
    }
  }),
);

it.effect(
  "advises one line under an open question of its own project's run, and answers nothing",
  () =>
    Effect.gen(function* () {
      const runs = [
        runOf("1", OWN),
        runOf("2", "project:another"),
        cardOf("3", OWN, "proposal"),
        cardOf("4", "project:another", "proposal"),
      ];
      // What sends the advice on, on a question that can.
      let data: unknown;
      const advised: Array<ReadonlyArray<string>> = [];
      const workflows = {
        get: (runId: string) =>
          Effect.succeed({
            run: runs.find((run) => run.runId === runId)!,
            steps: [],
            references: [],
            questions: [
              {
                runId,
                name: "merge",
                request: { title: "Merge it?", data },
                askedAt: "2026-12-25T10:00:00.000Z",
                asking: "asking-1",
                thread: null,
              },
            ],
          } as never),
        advise: (runId: string, name: string, asking: string, text: string) =>
          Effect.sync(() => (advised.push([runId, name, asking, text]), "advised" as const)),
        answer: () => Effect.die("no answer"),
      };
      const run = (input: Record<string, unknown>) =>
        call({ action: "advise", ...input }).pipe(
          Effect.provide(handlersWith(workflows, "dispatcher")),
        );
      expect(
        yield* run({ runId: "1", question: "merge", text: "  Yes: CI is green  " }),
      ).toMatchObject({ done: { runId: "1" } });
      expect(advised).toEqual([["1", "merge", "asking-1", "Yes: CI is green"]]);
      // What an emoji or Persian writing needs stays.
      const shaped = "⚠\ufe0f 👩\u200d💻 \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645";
      yield* run({ runId: "1", question: "merge", text: shaped });
      expect(advised.pop()?.[3]).toBe(shaped);
      // Another project's run, a question that isn't open, more than one line, or characters that don't show: refused.
      for (const input of [
        { runId: "2", question: "merge", text: "Yes" },
        { runId: "4", question: "merge", text: "Yes" },
        { runId: "1", question: "permit", text: "Yes" },
        { runId: "1", question: "merge", text: "Yes\nand merge the next one too" },
        { runId: "1", question: "merge", text: "Yes\u2028and merge the next one too" },
        { runId: "1", question: "merge", text: "Yes\tand merge" },
        { runId: "1", question: "merge", text: "Hold\u202e: merge" },
        { runId: "1", question: "merge", text: "Hold\u200b: merge" },
        { runId: "1", question: "merge", text: "Hold \u3164\u2800 merge" },
        { runId: "1", question: "merge", text: "x".repeat(ADVICE_LIMIT + 1) },
        { runId: "1", question: "merge" },
      ]) {
        expect(yield* run(input)).toMatchObject({ code: "invalid_request" });
      }
      expect(advised).toHaveLength(1);
      // Under a proposal of its own too.
      expect(yield* run({ runId: "3", question: "merge", text: "Yes" })).toMatchObject({
        done: { runId: "3" },
      });
      // Where the owner can send it on as their own instruction, there is room for one.
      data = { advice: { choice: "Send it back" } };
      const most = "x".repeat(INSTRUCTION_LIMIT);
      expect(yield* run({ runId: "1", question: "merge", text: most })).toMatchObject({
        done: { runId: "1" },
      });
      expect(yield* run({ runId: "1", question: "merge", text: `${most}x` })).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("at most 1000 characters"),
      });
      expect(advised).toHaveLength(3);
    }),
);

it.effect("asks the owner for a new site, and for none that is open, refused or misspelt", () =>
  Effect.gen(function* () {
    const started: Array<{ workflow: string; payload: unknown; key: string | undefined }> = [];
    const workflows = {
      start: (workflow: string, payload: unknown, options?: { idempotencyKey?: string }) =>
        Effect.sync(() => {
          started.push({ workflow, payload, key: options?.idempotencyKey });
          return { runId: "card-1" } as never;
        }),
      waitFor: () => Effect.succeed({ ...runOf("card-1", OWN), status: "waiting" } as never),
    };
    const layer = handlersWith(workflows, "dispatcher", {
      dispatcher_sites: "docs.example.com",
      dispatcher_sites_refused: "*.example.net",
    });
    const ask = (site: string, text = "Its docs say how tax rounds.") =>
      call({ action: "site", site, text }).pipe(Effect.provide(layer));

    for (const [site, says] of [
      ["docs.example.com", "is open to your box already"],
      ["api.github.com", "is open to your box already"],
      ["tracker.example.net", "The owner said no to tracker.example.net"],
      ["https://new.example.org/page", "one site's whole name"],
      ["*.example.org", "one site's whole name"],
      ["10.0.0.1", "one site's whole name"],
    ] as const) {
      const refused = yield* ask(site);
      expect(refused, site).toMatchObject({ code: "invalid_request" });
      expect((refused as { message: string }).message, site).toContain(says);
    }
    for (const why of ["", "two\nlines", "x".repeat(REASON_LIMIT + 1)]) {
      expect(yield* ask("new.example.org", why)).toMatchObject({ code: "invalid_request" });
    }
    expect(started).toEqual([]);

    expect(yield* ask(" New.Example.org. ")).toMatchObject({
      done: { runId: "card-1", status: "waiting" },
    });
    expect(started).toMatchObject([
      {
        workflow: "loop-dispatcher-site",
        payload: { projectId: OWN, site: "new.example.org", why: "Its docs say how tax rounds." },
      },
    ]);
    // Under the project's proposals, whose ends the loop's watcher tells the dispatcher of.
    expect(started[0]?.key?.startsWith(`${sitesKey(OWN)}new.example.org/`)).toBe(true);

    // SSH is asked for apart: an https Yes doesn't open it, and GitHub is never open so.
    const overSsh = handlersWith(workflows, "dispatcher", {
      dispatcher_all_sites: true,
      dispatcher_sites_refused: "*.example.net",
      dispatcher_ssh_sites: "git.example.com",
      dispatcher_ssh_sites_refused: "no.example.com",
    });
    const askSsh = (site: string) =>
      call({ action: "site", site, text: "To publish the package.", ssh: true }).pipe(
        Effect.provide(overSsh),
      );
    for (const [site, says] of [
      ["git.example.com", "is open to your box already, over SSH"],
      ["no.example.com", "The owner said no to SSH to no.example.com"],
      ["git.example.net", "The owner said no to SSH to git.example.net"],
      ["github.com", "GitHub is never open over SSH"],
      ["ssh.github.com", "GitHub is never open over SSH"],
    ] as const) {
      expect(yield* askSsh(site), site).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining(says),
      });
    }
    expect(started).toHaveLength(1);
    expect(yield* askSsh("new.example.org")).toMatchObject({ done: { runId: "card-1" } });
    const asked = started.pop();
    expect(asked?.payload).toEqual({
      projectId: OWN,
      site: "new.example.org",
      why: "To publish the package.",
      ssh: true,
    });
    expect(asked?.key?.startsWith(`${sitesKey(OWN)}new.example.org:ssh/`)).toBe(true);

    const off = yield* call({ action: "site", site: "new.example.org", text: "Its docs." }).pipe(
      Effect.provide(handlersWith(workflows, "dispatcher")),
    );
    expect(off).toMatchObject({ code: "invalid_request" });
    expect(started).toHaveLength(1);
  }),
);
