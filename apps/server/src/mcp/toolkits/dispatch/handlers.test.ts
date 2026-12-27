// oxlint-disable effecttsgo/node-builtin-import -- reads the warden's source to pin its refusal's words
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId, type WorkflowRun } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as DispatcherSites from "../../../workflows/dispatcherSites.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as DispatchHandlers from "./handlers.ts";
import {
  DispatchToolkit,
  notesHistoryKey,
  notesKey,
  proposalsKey,
  questionsKey,
  REASON_LIMIT,
  sitesKey,
  retriesKey,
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

it.effect("a dispatcher reads only the runs about its own project's tickets", () =>
  Effect.gen(function* () {
    const runs = [runOf("1", OWN), runOf("2", "project:another"), runOf("3", undefined)];
    const workflows = {
      list: () => Effect.succeed(runs),
      get: (runId: string) =>
        Effect.succeed({
          run: runs.find((run) => run.runId === runId)!,
          steps: [],
          references: [],
          questions: [],
        } as never),
    };
    const listed = yield* call({ action: "runs" }).pipe(
      Effect.provide(handlersWith(workflows, "dispatcher")),
    );
    expect(
      (listed as { readonly runs: ReadonlyArray<{ readonly runId: string }> }).runs.map(
        (run) => run.runId,
      ),
    ).toEqual(["1"]);
    const another = yield* call({ action: "run", runId: "2" }).pipe(
      Effect.provide(handlersWith(workflows, "dispatcher")),
    );
    expect(another).toMatchObject({ code: "invalid_request" });
    const own = yield* call({ action: "run", runId: "1" }).pipe(
      Effect.provide(handlersWith(workflows, "dispatcher")),
    );
    expect(own).toMatchObject({ run: { runId: "1", pauses: 1 } });
  }),
);

it.effect("no thread but a dispatcher may use it", () =>
  Effect.gen(function* () {
    for (const role of ["reviewer", undefined] as const) {
      const refused = yield* call({ action: "runs" }).pipe(
        Effect.provide(handlersWith({ list: () => Effect.succeed([]) }, role)),
      );
      expect(refused).toMatchObject({ code: "invalid_request" });
    }
  }),
);

it.effect("keeps the project file under its own project, with its earlier versions", () =>
  Effect.gen(function* () {
    const store = new Map<string, unknown>();
    const workflows = {
      stored: (prefix: string) =>
        Effect.succeed(
          [...store]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => ({ key, value: value as never })),
        ),
      storeSet: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)),
    };
    const layer = handlersWith(workflows, "dispatcher");
    expect(yield* call({ action: "notes" }).pipe(Effect.provide(layer))).toEqual({ notes: null });
    yield* call({ action: "notes_set", text: "Goal: ship the dark mode." }).pipe(
      Effect.provide(layer),
    );
    yield* call({ action: "notes_set", text: "Goal: ship the CSV export." }).pipe(
      Effect.provide(layer),
    );
    const read = yield* call({ action: "notes" }).pipe(Effect.provide(layer));
    expect(read).toMatchObject({ notes: { text: "Goal: ship the CSV export." } });
    expect(store.get(notesHistoryKey(OWN))).toMatchObject([{ text: "Goal: ship the dark mode." }]);
    expect([...store.keys()].toSorted()).toEqual([notesKey(OWN), notesHistoryKey(OWN)].toSorted());
  }),
);

/** A store the test reads back, as `stored` and `storeSet` keep it. */
const storeOf = (store: Map<string, unknown>) => ({
  stored: (prefix: string) =>
    Effect.succeed(
      [...store]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value: value as never })),
    ),
  storeSet: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)),
});

const step = (name: string, status: "completed" | "failed", detail: string | null = null) => ({
  name,
  kind: "agent" as const,
  status,
  attempts: 1,
  detail,
  threadId: null,
  environmentId: null,
  result: null,
});

it.effect("retries a failed step at most twice, then leaves it to the owner", () =>
  Effect.gen(function* () {
    const store = new Map<string, unknown>();
    const resumed: Array<string> = [];
    let failing = "build";
    const workflows = {
      ...storeOf(store),
      get: (runId: string) =>
        Effect.succeed({
          run: runOf(runId, runId === "9" ? "project:another" : OWN),
          steps: [step("plan", "completed"), step(failing, "failed", "npm test exited with 1")],
          references: [],
          questions: [],
        } as never),
      resume: (runId: string) => Effect.sync(() => void resumed.push(runId)),
    };
    const layer = handlersWith(workflows, "dispatcher");
    const texts: Array<unknown> = [];
    for (let n = 0; n < 3; n++) {
      const result = yield* call({ action: "retry", runId: "1" }).pipe(Effect.provide(layer));
      texts.push((result as { done?: { text: string } }).done?.text ?? result);
    }
    expect(texts.slice(0, 2)).toEqual([
      'Running step "build" again, retry 1 of 2.',
      'Running step "build" again, retry 2 of 2.',
    ]);
    expect(texts[2]).toMatchObject({
      code: "invalid_request",
      message:
        'Not retried: step "build" of run 1 was retried 2 times already, so the owner decides now.',
    });
    // Another step of the run has two of its own.
    failing = "review";
    const other = yield* call({ action: "retry", runId: "1" }).pipe(Effect.provide(layer));
    expect(other).toMatchObject({ done: { text: 'Running step "review" again, retry 1 of 2.' } });
    expect(resumed).toEqual(["1", "1", "1"]);
    expect(store.get(retriesKey(OWN, "1"))).toEqual({ build: 2, review: 1 });
    // Not another project's.
    const another = yield* call({ action: "retry", runId: "9" }).pipe(Effect.provide(layer));
    expect(another).toMatchObject({ code: "invalid_request" });
    expect(resumed).toHaveLength(3);
  }),
);

it.effect("counts every failed step a retry runs again, as reviewers side by side fail", () =>
  Effect.gen(function* () {
    const store = new Map<string, unknown>();
    const resumed: Array<string> = [];
    let failing = ["review/1/a", "review/1/b"];
    const workflows = {
      ...storeOf(store),
      get: (runId: string) =>
        Effect.succeed({
          run: runOf(runId, OWN),
          steps: failing.map((name) => step(name, "failed")),
          references: [],
          questions: [],
        } as never),
      resume: (runId: string) => Effect.sync(() => void resumed.push(runId)),
    };
    const layer = handlersWith(workflows, "dispatcher");
    const first = yield* call({ action: "retry", runId: "1" }).pipe(Effect.provide(layer));
    expect(first).toMatchObject({
      done: {
        text: 'Running steps "review/1/a" (retry 1 of 2) and "review/1/b" (retry 1 of 2) again.',
      },
    });
    // b passes; a fails twice more: its second retry is its last.
    failing = ["review/1/a"];
    yield* call({ action: "retry", runId: "1" }).pipe(Effect.provide(layer));
    const third = yield* call({ action: "retry", runId: "1" }).pipe(Effect.provide(layer));
    expect(third).toMatchObject({ code: "invalid_request" });
    expect(resumed).toEqual(["1", "1"]);
    expect(store.get(retriesKey(OWN, "1"))).toEqual({ "review/1/a": 2, "review/1/b": 1 });
  }),
);

it.effect("lets only one of two retries at once take a step's last retry", () =>
  Effect.gen(function* () {
    const store = new Map<string, unknown>([[retriesKey(OWN, "1"), { build: 1 }]]);
    const resumed: Array<string> = [];
    const kept = storeOf(store);
    const workflows = {
      // Each read gives the other call its turn, as a busy database would.
      stored: (prefix: string) => Effect.andThen(Effect.yieldNow, kept.stored(prefix)),
      storeSet: (key: string, value: unknown) =>
        Effect.andThen(Effect.yieldNow, kept.storeSet(key, value)),
      get: (runId: string) =>
        Effect.succeed({
          run: runOf(runId, OWN),
          steps: [step("build", "failed")],
          references: [],
          questions: [],
        } as never),
      resume: (runId: string) => Effect.sync(() => void resumed.push(runId)),
    };
    const layer = handlersWith(workflows, "dispatcher");
    const both = yield* Effect.all(
      [call({ action: "retry", runId: "1" }), call({ action: "retry", runId: "1" })],
      { concurrency: "unbounded" },
    ).pipe(Effect.provide(layer));
    expect(both.filter((one) => (one as { done?: unknown }).done !== undefined)).toHaveLength(1);
    expect(
      both.filter((one) => (one as { code?: string }).code === "invalid_request"),
    ).toHaveLength(1);
    expect(resumed).toEqual(["1"]);
    expect(store.get(retriesKey(OWN, "1"))).toEqual({ build: 2 });
  }),
);

it.effect("retries nothing that waits on the owner or isn't paused", () =>
  Effect.gen(function* () {
    const resumed: Array<string> = [];
    const workflows = {
      ...storeOf(new Map()),
      get: (runId: string) =>
        Effect.succeed({
          run: { ...runOf(runId, OWN), ...(runId === "2" ? { status: "running" } : {}) },
          steps: [step("build", "failed")],
          references: [],
          questions: runId === "1" ? [{ name: "pickup", request: { title: "Pick it up?" } }] : [],
        } as never),
      resume: (runId: string) => Effect.sync(() => void resumed.push(runId)),
    };
    const layer = handlersWith(workflows, "dispatcher");
    for (const runId of ["1", "2"]) {
      const refused = yield* call({ action: "retry", runId }).pipe(Effect.provide(layer));
      expect(refused).toMatchObject({ code: "invalid_request" });
    }
    expect(resumed).toEqual([]);
  }),
);

/** The warden's refusal for the day's limit, as its own source words it, with made-up sums. */
const wardenSays = () => {
  const source = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "../../../../../../loop/warden/src/warden.rs"),
    "utf8",
  );
  const formats = [...source.matchAll(/"project \{project:\?\} has spent [^"]*"/g)].map((found) =>
    found[0].slice(1, -1),
  );
  const render = (format: string) =>
    format
      .replace("{project:?}", '"example"')
      .replace(/\{(spent|total)\}/, "4200000")
      .replace("{floor}", "5000000")
      .replace("{}", "900000");
  return {
    refused: formats.filter((format) => format.includes("more would pass it")).map(render),
    allowed: formats.filter((format) => !format.includes("more would pass it")).map(render),
  };
};

it("knows the warden's refusal for the day's limit by its own words, and only that", () => {
  const { refused, allowed } = wardenSays();
  expect(refused).toHaveLength(1);
  expect(allowed.length).toBeGreaterThan(0);
  for (const text of refused) expect(DispatchHandlers.SPENDING_REFUSED.test(text)).toBe(true);
  for (const text of allowed) expect(DispatchHandlers.SPENDING_REFUSED.test(text)).toBe(false);
});

it.effect("doesn't count a retry the day's spending limit refuses, and says why", () =>
  Effect.gen(function* () {
    const store = new Map<string, unknown>();
    const resumed: Array<string> = [];
    const [refusal] = wardenSays().refused;
    let detail = `credential refused: ${refusal}`;
    const workflows = {
      ...storeOf(store),
      get: (runId: string) =>
        Effect.succeed({
          run: runOf(runId, OWN),
          steps: [step("build", "failed", detail)],
          references: [],
          questions: [],
        } as never),
      resume: (runId: string) => Effect.sync(() => void resumed.push(runId)),
    };
    const layer = handlersWith(workflows, "dispatcher");
    const refused = yield* call({ action: "retry", runId: "1" }).pipe(Effect.provide(layer));
    expect(refused).toMatchObject({ code: "invalid_request" });
    expect((refused as { message: string }).message).toContain(
      "the project has spent all the owner allows it today",
    );
    expect(resumed).toEqual([]);
    expect(store.size).toBe(0);
    // Worded otherwise, it fails as any step does, and counts.
    detail = "the project went over its budget";
    const counted = yield* call({ action: "retry", runId: "1" }).pipe(Effect.provide(layer));
    expect(counted).toMatchObject({ done: { text: 'Running step "build" again, retry 1 of 2.' } });
    expect(store.get(retriesKey(OWN, "1"))).toEqual({ build: 1 });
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
    // The proposal is about the dispatcher's thread, which shows its card, and names its project.
    expect(started[0]!.subject).toMatchObject({
      kind: "thread",
      address: { threadId: "thread-dispatcher", projectId: OWN },
    });
    // Each call its own run: two starts are two checks.
    expect(new Set(started.map((one) => one.key)).size).toBe(3);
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

/** A question run of a dispatcher's, as `t3_dispatch` starts it for `projectId`. */
const questionOf = (runId: string, projectId: string): WorkflowRun => ({
  ...runOf(runId, undefined),
  workflow: "loop-dispatcher-ask",
  title: "Question: Raise the budget?",
  status: "waiting",
  detail: "question",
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
        Effect.succeed({ ...questionOf(runId, OWN), status, detail: "the tracker is down" }),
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

it.effect("lists its own open questions, and takes back only one of those", () =>
  Effect.gen(function* () {
    const runs = [
      questionOf("1", OWN),
      questionOf("2", "project:another"),
      { ...questionOf("3", OWN), workflow: "loop-dispatcher-propose" },
      questionOf("4", OWN),
    ];
    const withdrawn: Array<ReadonlyArray<string>> = [];
    const workflows = {
      list: () => Effect.succeed(runs),
      get: (runId: string) =>
        Effect.succeed({
          run: runs.find((run) => run.runId === runId)!,
          steps: [],
          references: [],
          questions: [],
        } as never),
      // The owner answered the fourth just before.
      withdraw: (runId: string, name: string) =>
        Effect.sync(() => {
          if (runId === "4") return "not_open" as const;
          withdrawn.push([runId, name]);
          return "withdrawn" as const;
        }),
    };
    const run = (input: Record<string, unknown>) =>
      call({ action: "withdraw", ...input }).pipe(
        Effect.provide(handlersWith(workflows, "dispatcher")),
      );
    expect(yield* run({})).toMatchObject({ runs: [{ runId: "1" }, { runId: "4" }] });
    expect(yield* run({ runId: "1" })).toMatchObject({ done: { runId: "1" } });
    for (const runId of ["2", "3", "4"]) {
      expect(yield* run({ runId })).toMatchObject({ code: "invalid_request" });
    }
    // Not open may also be not on its card yet: the reply claims no answer.
    expect(yield* run({ runId: "4" })).toMatchObject({
      message: expect.stringContaining("its card isn't up yet, so try again in a minute"),
    });
    expect(withdrawn).toEqual([["1", "question"]]);
  }),
);

it.effect("lists an open question behind a page of other waiting runs", () =>
  Effect.gen(function* () {
    const others = Array.from({ length: 500 }, (_, index) =>
      questionOf(`other-${index}`, "project:another"),
    );
    const workflows = {
      list: (filter?: { readonly before?: string }) =>
        Effect.succeed(filter?.before === "other-499" ? [questionOf("1", OWN)] : others),
    };
    const listed = yield* call({ action: "withdraw" }).pipe(
      Effect.provide(handlersWith(workflows, "dispatcher")),
    );
    expect(listed).toMatchObject({ runs: [{ runId: "1" }] });
  }),
);

it.effect("leaves propose, start, retry, advise, ask and withdraw to a dispatcher", () =>
  Effect.gen(function* () {
    const workflows = {
      start: () => Effect.die("no start"),
      get: () => Effect.die("no read"),
    };
    for (const input of [
      { action: "propose", title: "X" },
      { action: "start", ticket: "https://linear.app/team/issue/GEN-1" },
      { action: "retry", runId: "1" },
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
      const runs = [runOf("1", OWN), runOf("2", "project:another")];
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
                request: { title: "Merge it?" },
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
        { runId: "1", question: "permit", text: "Yes" },
        { runId: "1", question: "merge", text: "Yes\nand merge the next one too" },
        { runId: "1", question: "merge", text: "Yes\u2028and merge the next one too" },
        { runId: "1", question: "merge", text: "Yes\tand merge" },
        { runId: "1", question: "merge", text: "Hold\u202e: merge" },
        { runId: "1", question: "merge", text: "Hold\u200b: merge" },
        { runId: "1", question: "merge", text: "Hold \u3164\u2800 merge" },
        { runId: "1", question: "merge", text: "x".repeat(301) },
        { runId: "1", question: "merge" },
      ]) {
        expect(yield* run(input)).toMatchObject({ code: "invalid_request" });
      }
      expect(advised).toHaveLength(1);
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

    const off = yield* call({ action: "site", site: "new.example.org", text: "Its docs." }).pipe(
      Effect.provide(handlersWith(workflows, "dispatcher")),
    );
    expect(off).toMatchObject({ code: "invalid_request" });
    expect(started).toHaveLength(1);
  }),
);
