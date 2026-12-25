import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId, type WorkflowRun } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as DispatchHandlers from "./handlers.ts";
import { DispatchToolkit, notesHistoryKey, notesKey } from "./tools.ts";

// The test kit's threads all belong to this project, on this provider.
const OWN = "project:mcp-test";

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
