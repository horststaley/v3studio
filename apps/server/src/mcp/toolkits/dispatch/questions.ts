import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { WorkflowReferenceKind, type WorkflowRun } from "@t3tools/contracts/workflow";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Workflows from "../../../workflows/Workflows.ts";
import { aboutTicketOf } from "../../dispatcherProject.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { QUESTION_LIMIT, QUESTION_TITLE_LIMIT, questionsKey } from "./tools.ts";

/** The loop's workflow of a dispatcher's own questions, and the step of it that asks. */
const QUESTIONS = "loop-dispatcher-ask";
const QUESTION = "question";
/** How long a question is waited for to reach its card. */
const ASK_WAITS = "1 minute";
/** How many runs a read lists at once. */
const PAGE = 500;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const refused = (error: Workflows.WorkflowError) => invalid(error.message);

// Line ends, tabs and what no app draws or what reorders the text beside it, but not a joiner or a
// selector that writing or an emoji needs: `UNSEEN` in `loop/workflows/lib/briefs.ts`.
const NOT_SHOWN =
  /(?!(?<=[^\p{ASCII}\p{DI}]\p{VS}?)[\u200c\u200d](?=[^\p{ASCII}\p{DI}])|(?<=[^\p{ASCII}\p{DI}]|[0-9#*])\p{VS})[\p{Cc}\p{DI}\u2028\u2029\u2800\ufff9-\ufffb]/u;

/** Whether `text` is one line that shows as it is written. */
export const oneLine = (text: string) => text.trim() !== "" && !NOT_SHOWN.test(text);

/**
 * What a run a dispatcher starts for itself is about: the dispatcher's thread, which shows the card
 * of one that asks the owner. It names the project it is for, which stays when the thread moves;
 * the loop reads that as this project's run.
 */
export const aboutDispatcher = Effect.fn("dispatch.aboutDispatcher")(function* (projectId: string) {
  const threadId = (yield* McpInvocationContext.McpInvocationContext).thread?.threadId;
  if (threadId === undefined) return {};
  return {
    subject: {
      kind: WorkflowReferenceKind.thread,
      key: threadId,
      address: { threadId, projectId },
      title: "",
    },
  };
});

const askedFor = (run: WorkflowRun, projectId: string) =>
  run.workflow === QUESTIONS &&
  run.subject?.kind === WorkflowReferenceKind.thread &&
  (run.subject.address as { readonly projectId?: unknown } | null)?.projectId === projectId;

/** Asks the owner a question of the dispatcher's own, on a card. */
export const ask = Effect.fn("dispatch.ask")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: {
    readonly title?: string | undefined;
    readonly body?: string | undefined;
    readonly choices?: ReadonlyArray<{ readonly label: string; readonly does: string }> | undefined;
    readonly ticket?: string | undefined;
    readonly runId?: string | undefined;
  },
) {
  const { title, body, choices, ticket, runId: about } = input;
  if (title === undefined || body === undefined || body.trim() === "" || choices === undefined) {
    return yield* invalid("ask needs `title`, `body` (the question) and `choices`.");
  }
  if (title.length > QUESTION_TITLE_LIMIT || body.length > QUESTION_LIMIT) {
    return yield* invalid(
      `A question's title is at most ${QUESTION_TITLE_LIMIT} characters and its body ${QUESTION_LIMIT}.`,
    );
  }
  if (![title, ...choices.flatMap(({ label, does }) => [label, does])].every(oneLine)) {
    return yield* invalid(
      "The title, and each choice's `label` and `does`, is one line, not empty, with no invisible characters.",
    );
  }
  if (new Set(choices.map(({ label }) => label.trim())).size < choices.length) {
    return yield* invalid("Each choice needs a `label` of its own.");
  }
  if (ticket !== undefined && about !== undefined) {
    return yield* invalid("Name the ticket or the run it is about, not both.");
  }
  let run: string | undefined;
  if (about !== undefined) {
    const found = yield* workflows.get(about).pipe(Effect.mapError(refused));
    if (!aboutTicketOf(found.run, projectId)) {
      return yield* invalid(`Run ${about} is not about a ticket of your project.`);
    }
    run = found.run.title;
  }
  const key = yield* Effect.sync(SecureRandom.uuidV4Unsafe);
  const { runId } = yield* workflows
    .start(
      QUESTIONS,
      {
        projectId,
        title,
        question: body,
        choices,
        ...(ticket === undefined ? {} : { ticket }),
        ...(run === undefined ? {} : { run }),
      },
      {
        idempotencyKey: `${questionsKey(projectId)}${key}/`,
        ...(yield* aboutDispatcher(projectId)),
      },
    )
    .pipe(Effect.mapError(refused));
  const now = yield* workflows
    .waitFor(runId, (one) => one.status !== "running")
    .pipe(Effect.timeoutOption(ASK_WAITS));
  if (Option.isNone(now)) {
    return {
      runId,
      status: "running" as const,
      text: "It's still getting ready to ask the owner. You get a message with the answer.",
    };
  }
  const { status, detail } = now.value;
  if (status === "waiting") {
    return {
      runId,
      status,
      text: "The owner has it on a card. You get a message with the answer, or when it runs out.",
    };
  }
  if (status === "paused") {
    // Left paused before it asked, it would keep a place among the open questions.
    yield* workflows
      .cancel(runId, "A dispatcher's question whose step failed ends, so another can be asked")
      .pipe(Effect.ignore);
    return {
      runId,
      status: "cancelled" as const,
      text: `Not asked: ${detail ?? "a step failed"}`,
    };
  }
  if (status === "completed") {
    // Answered or closed before this looked: only the message tells the answer, once.
    return { runId, status, text: "It was asked, and has ended: a message says how." };
  }
  return { runId, status, text: `Not asked: ${detail ?? "it ended first"}` };
});

/** The project's questions that wait for the owner, newest first. */
export const openQuestions = Effect.fn("dispatch.openQuestions")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
) {
  const found: Array<WorkflowRun> = [];
  let before: string | undefined;
  for (;;) {
    const waiting: ReadonlyArray<WorkflowRun> = yield* workflows
      .list({ status: "waiting", limit: PAGE, ...(before === undefined ? {} : { before }) })
      .pipe(Effect.mapError(refused));
    found.push(...waiting.filter((run) => askedFor(run, projectId)));
    before = waiting.at(-1)?.runId;
    if (waiting.length < PAGE) return found;
  }
});

/** Takes back an open question of the dispatcher's own. */
export const takeBack = Effect.fn("dispatch.takeBack")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  runId: string,
) {
  const found = yield* workflows.get(runId).pipe(Effect.mapError(refused));
  if (!askedFor(found.run, projectId)) {
    return yield* invalid(`Run ${runId} is not a question of yours.`);
  }
  // Closed in one write, so an answer that came first stands and is still told.
  const outcome = yield* workflows
    .withdraw(runId, QUESTION, { by: "the project's dispatcher" })
    .pipe(Effect.mapError(refused));
  if (outcome === "not_open") {
    return yield* invalid(
      "That question isn't open: its card isn't up yet, so try again in a minute, or it has ended, and a message says how.",
    );
  }
  return { runId, status: "running" as const, text: "Taken back: its card is gone." };
});
