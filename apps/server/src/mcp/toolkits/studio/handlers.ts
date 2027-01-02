import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { STUDIO_CHANGE_WORKFLOW, type StudioError } from "@t3tools/contracts/studio";
import { WorkflowReferenceKind } from "@t3tools/contracts/workflow";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as StudioSettings from "../../../studio/StudioSettings.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { StudioToolkit } from "./tools.ts";

/** How long a card is waited for to reach the owner. */
const ASK_WAITS = "1 minute";
/** How many of this chat's cards may wait for the owner at once, with those still on their way. */
const OPEN_MOST = 5;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const refused = (error: Workflows.WorkflowError | StudioError) => invalid(error.message);

/** The calling thread, which has the role `studio`: of the loop's workflows only the Studio chat's give it. */
const studioThread = Effect.gen(function* () {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  return thread?.workflowRole === "studio"
    ? thread.threadId
    : yield* invalid("Only the Studio chat can use this tool.");
});

/** The cards of this chat that wait for the owner: not the runs that only wait to tell it an answer. */
const openCards = (workflows: Workflows.Workflows["Service"], threadId: string) =>
  Effect.all([workflows.list({ subject: threadId, status: "waiting" }), workflows.questions]).pipe(
    Effect.map(([runs, questions]) =>
      runs.filter(
        ({ runId, workflow }) =>
          workflow === STUDIO_CHANGE_WORKFLOW && questions.some((asked) => asked.runId === runId),
      ),
    ),
    Effect.mapError(refused),
  );

/** How many of this chat's changes at work or paused have no answer yet: each can still put up its card. */
const gettingReady = Effect.fn("studio.gettingReady")(function* (
  workflows: Workflows.Workflows["Service"],
  threadId: string,
) {
  const runs = yield* Effect.forEach(["running", "paused"] as const, (status) =>
    workflows.list({ subject: threadId, status }),
  );
  const asked = yield* Effect.forEach(
    runs.flat().filter(({ workflow }) => workflow === STUDIO_CHANGE_WORKFLOW),
    ({ runId }) => workflows.get(runId),
  );
  return asked.filter(
    ({ steps }) => !steps.some(({ kind, status }) => kind === "ask" && status === "completed"),
  ).length;
}, Effect.mapError(refused));

/** One at a time, each until its card is up: cards asked for together are then counted too. */
const askInTurn = Semaphore.makeUnsafe(1).withPermits(1);

const ask = Effect.fn("studio.ask")(function* (
  threadId: string,
  project: string,
  changes: ReadonlyArray<{ readonly setting: string; readonly value: Schema.Json }>,
) {
  const studio = yield* StudioSettings.StudioSettings;
  const workflows = yield* Workflows.Workflows;
  const asked = yield* studio.asked({ project, changes }).pipe(Effect.mapError(refused));
  // Those on their way first: one whose card comes up in between is counted twice, not missed.
  const coming = yield* gettingReady(workflows, threadId);
  const open = (yield* openCards(workflows, threadId)).length;
  if (coming + open >= OPEN_MOST) {
    return yield* invalid(
      coming === 0
        ? `The owner has ${OPEN_MOST} of your cards open, the most at once. Ask them to answer one first.`
        : `The owner has ${open} of your cards open and ${coming} on the way, and ${OPEN_MOST} is the most at once. Ask them to answer one first, or to look on the Workflows page if none comes up.`,
    );
  }
  const key = yield* Effect.sync(SecureRandom.uuidV4Unsafe);
  const { runId } = yield* workflows
    .start(
      STUDIO_CHANGE_WORKFLOW,
      { project, changes: asked, chat: threadId },
      {
        idempotencyKey: `studio/change/${key}/`,
        // The chat shows the cards of the runs about its thread.
        subject: {
          kind: WorkflowReferenceKind.thread,
          key: threadId,
          address: { threadId },
          title: "",
        },
      },
    )
    .pipe(Effect.mapError(refused));
  const run = yield* workflows
    .waitFor(runId, (now) => now.status !== "running")
    .pipe(Effect.timeoutOption(ASK_WAITS));
  const status = Option.isNone(run) ? "running" : run.value.status;
  if (status === "waiting") {
    return "The owner has it on a card. Nothing has changed yet: a message tells you how it ended.";
  }
  if (status === "running") {
    // It can still find that there is nothing to ask, and ends then without a card or a message.
    return "It's still getting ready to ask the owner, and nothing has changed yet. Don't say that there is a card until `cards` lists it: only then does a message tell you how it ended.";
  }
  return status === "completed"
    ? "It was asked, and has ended: a message says how."
    : yield* invalid(
        `Not asked: ${(Option.isSome(run) ? run.value.detail : null) ?? "it ended first"}`,
      );
}, askInTurn);

export const layer = McpToolAccess.toLayer(StudioToolkit, {
  t3_studio: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const threadId = yield* studioThread;
      const studio = yield* StudioSettings.StudioSettings;
      const { project } = input;
      switch (input.action) {
        case "settings":
          return { read: yield* studio.app.pipe(Effect.mapError(refused)) };
        case "project":
          return project === undefined
            ? yield* invalid("project needs `project`, a project's name.")
            : {
                read: yield* studio.project(project, input.setting).pipe(Effect.mapError(refused)),
              };
        case "history":
          return { read: yield* studio.history(project).pipe(Effect.mapError(refused)) };
        case "models":
          return { read: yield* studio.models };
        case "cards": {
          const workflows = yield* Workflows.Workflows;
          const open = yield* openCards(workflows, threadId);
          return { read: open.map(({ title, startedAt }) => ({ title, askedAt: startedAt })) };
        }
        case "ask":
          return project === undefined || input.changes === undefined
            ? yield* invalid("ask needs `project` and `changes`.")
            : { text: yield* ask(threadId, project, input.changes) };
        case "change": {
          if (input.setting === undefined || input.value === undefined) {
            return yield* invalid("change needs `setting` and `value`.");
          }
          const change = yield* studio
            .change({ setting: input.setting, project, value: input.value })
            .pipe(Effect.mapError(refused));
          return change === null
            ? { text: "It already is so, so nothing changed." }
            : {
                text: `${change.title}: ${change.before} before, ${change.after} now.`,
                studioChangeId: change.id,
              };
        }
      }
    }),
  ),
});
