import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as DispatcherSites from "../../../workflows/dispatcherSites.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import { aboutTicketOf, callingDispatcherProject } from "../../dispatcherProject.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { aboutDispatcher, ask, oneLine, openQuestions, takeBack } from "./questions.ts";
import {
  ADVICE_LIMIT,
  DispatchToolkit,
  experimentsKey,
  INPUT_LIMIT,
  proposalsKey,
  REASON_LIMIT,
  sitesKey,
  WAKE_LIMIT,
  wakesKey,
} from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const refused = (error: Workflows.WorkflowError) => invalid(error.message);

/** The project of the dispatcher calling, which every action is held to. */
const dispatcherProject = callingDispatcherProject.pipe(
  Effect.filterOrFail(Predicate.isNotUndefined, () =>
    invalid("Only a project's dispatcher thread can use this tool."),
  ),
);

const ENDED: ReadonlySet<string> = new Set(["completed", "stopped", "skipped", "cancelled"]);
/** How long a start is waited for, before the dispatcher is told to look again. */
const START_WAITS = "1 minute";

const newKey = (prefix: string) =>
  Effect.map(Effect.sync(SecureRandom.uuidV4Unsafe), (id) => `${prefix}${id}/`);

interface ActInput {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly ticket?: string | undefined;
  readonly runId?: string | undefined;
}

/** Where a card's run stands: it asks the owner at once, unless it finds it has nothing to ask. */
const askedNow = Effect.fn("dispatch.askedNow")(function* (
  workflows: Workflows.Workflows["Service"],
  runId: string,
) {
  const run = yield* workflows
    .waitFor(runId, (now) => now.status !== "running")
    .pipe(Effect.timeoutOption(START_WAITS));
  if (Option.isNone(run)) {
    return {
      runId,
      status: "running" as const,
      text: "It's still getting ready to ask the owner. You get a message when it is answered.",
    };
  }
  if (run.value.status === "waiting") {
    return {
      runId,
      status: "waiting" as const,
      text: "The owner has it on a card. You get a message when it is answered.",
    };
  }
  return { runId, status: run.value.status, text: run.value.detail ?? "" };
});

/** Asks the owner, on a card, to approve a ticket as the dispatcher wrote it. */
const propose = Effect.fn("dispatch.propose")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput,
) {
  if (input.title === undefined) return yield* invalid("propose needs `title`.");
  const { runId } = yield* workflows
    .start(
      "loop-dispatcher-propose",
      {
        projectId,
        title: input.title,
        body: input.body ?? "",
        ...(input.ticket === undefined ? {} : { ticket: input.ticket }),
      },
      {
        idempotencyKey: yield* newKey(proposalsKey(projectId)),
        ...(yield* aboutDispatcher(projectId)),
      },
    )
    .pipe(Effect.mapError(refused));
  return yield* askedNow(workflows, runId);
});

const lengthOf = (input: Schema.Json) => JSON.stringify(input).length;

/** Asks the owner, on a card, to approve one run of an experiment as the dispatcher wrote it. */
const proposeExperiment = Effect.fn("dispatch.proposeExperiment")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput & {
    readonly workflow?: string | undefined;
    readonly input?: Schema.Json | undefined;
  },
) {
  const { workflow, title, body, input: given } = input;
  if (
    workflow === undefined ||
    title === undefined ||
    body === undefined ||
    body.trim() === "" ||
    given === undefined
  ) {
    return yield* invalid(
      "experiment needs `workflow`, `title`, `body` (what it tries and why) and `input`.",
    );
  }
  if (lengthOf(given) > INPUT_LIMIT) {
    return yield* invalid(`An experiment's input is at most ${INPUT_LIMIT} characters of JSON.`);
  }
  const { runId } = yield* workflows
    .start(
      "loop-dispatcher-experiment",
      { projectId, workflow, title, body, input: given },
      {
        idempotencyKey: yield* newKey(experimentsKey(projectId)),
        ...(yield* aboutDispatcher(projectId)),
      },
    )
    .pipe(Effect.mapError(refused));
  return yield* askedNow(workflows, runId);
});

/** Asks the owner, on a card, to let the dispatcher's box reach a site. */
const askForSite = Effect.fn("dispatch.askForSite")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: ProjectId,
  input: ActInput & { readonly site?: string | undefined; readonly text?: string | undefined },
) {
  if (input.site === undefined || input.text === undefined) {
    return yield* invalid("site needs `site` and, in `text`, why you need it.");
  }
  const site = input.site.trim().toLowerCase().replace(/\.$/, "");
  if (!DispatcherSites.isSiteName(site)) {
    return yield* invalid(
      "`site` is one site's whole name, such as docs.example.com: no address, local name, port, path or *.",
    );
  }
  const why = input.text.trim();
  if (why.length > REASON_LIMIT || !oneLine(why)) {
    return yield* invalid(
      `Say why in one line of at most ${REASON_LIMIT} characters, none of them invisible.`,
    );
  }
  const sites = yield* (yield* DispatcherSites.DispatcherSites)
    .of(projectId)
    .pipe(Effect.mapError(refused));
  if (sites === null) return yield* invalid("Your project's dispatcher is off now.");
  const standing = DispatcherSites.standingOf(sites, site);
  if (standing === "allowed") {
    return yield* invalid(
      `${site} is open to your box already, over https on its usual port. If it still fails, the trouble is elsewhere.`,
    );
  }
  if (standing === "refused") {
    return yield* invalid(
      `The owner said no to ${site}, which holds until they change it in the project's workflow settings. Do without it.`,
    );
  }
  const { runId } = yield* workflows
    .start(
      "loop-dispatcher-site",
      { projectId, site, why },
      {
        idempotencyKey: yield* newKey(`${sitesKey(projectId)}${site}/`),
        ...(yield* aboutDispatcher(projectId)),
      },
    )
    .pipe(Effect.mapError(refused));
  return yield* askedNow(workflows, runId);
});

/** Starts a ticket's run, if the owner allows it, within the owner's number. */
const start = Effect.fn("dispatch.start")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput,
) {
  if (input.ticket === undefined) return yield* invalid("start needs `ticket`, its web address.");
  const { runId } = yield* workflows
    .start(
      "loop-dispatcher-start",
      { projectId, ticket: input.ticket },
      {
        idempotencyKey: yield* newKey(`loop/dispatcher-starts/${projectId}/`),
        ...(yield* aboutDispatcher(projectId)),
      },
    )
    .pipe(Effect.mapError(refused));
  const run = yield* workflows
    .waitFor(runId, (now) => ENDED.has(now.status) || now.status === "paused")
    .pipe(Effect.timeoutOption(START_WAITS));
  if (Option.isNone(run)) {
    return {
      runId,
      status: "running" as const,
      text: "Still checking, behind another start or waiting for the tracker. Read this run with `t3_workflow` in a few minutes: once it ends, it says whether it started the ticket's run, or why not.",
    };
  }
  if (run.value.status === "paused") {
    // A start goes one at a time: one left paused would hold up every later one.
    yield* workflows
      .cancel(runId, "A dispatcher's start whose step failed ends, so the next can go")
      .pipe(Effect.ignore);
    return {
      runId,
      status: "cancelled" as const,
      text: `Not started: ${run.value.detail ?? "a step failed"}`,
    };
  }
  return { runId, status: run.value.status, text: run.value.detail ?? "" };
});

/**
 * Sends a line to the agent building in a run of the project, while its step runs. Only a builder:
 * a reviewer reads without the dispatcher's word, and an agent with no role may do more than it.
 */
const message = Effect.fn("dispatch.message")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput & { readonly text?: string | undefined },
) {
  if (input.runId === undefined || input.text === undefined || input.text.trim() === "") {
    return yield* invalid("message needs `runId` and `text`.");
  }
  const runId = input.runId;
  const found = yield* workflows.get(runId).pipe(Effect.mapError(refused));
  if (!aboutTicketOf(found.run, projectId)) {
    return yield* invalid(`Run ${runId} is not about a ticket of your project.`);
  }
  const threads = yield* ThreadManagementService.ThreadManagementService;
  for (const step of found.steps) {
    if (step.status !== "running" || step.threadId === null || step.environmentId !== null) {
      continue;
    }
    const threadId = ThreadId.make(step.threadId);
    const sent = yield* threads.withWorkflowContinuation(
      threadId,
      Effect.gen(function* () {
        // Under the lock a step takes a thread with, so no other step has it before the message.
        const at = (yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)))
          ?.workflowRun;
        if (at?.role !== "builder" || at.runId !== runId || at.step !== step.name) return false;
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const orchestrator = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Into the turn under way only: a turn of its own would run outside the run's steps, so
        // one the message got, as when the turn had just ended, is stopped.
        const reply = yield* orchestrator
          .sendToThread(scope, {
            threadId,
            mode: "steer",
            message: `This message comes from the project's dispatcher, an agent, not from the owner.\n\n${input.text}`,
          })
          .pipe(
            // No turn is under way: the step is only starting, waits, or is about to end.
            Effect.catchIf(
              (error) => error.code === "thread_not_sendable",
              () => Effect.succeed(null),
            ),
          );
        if (reply === null) return false;
        if (reply.delivery === "steered") return true;
        yield* orchestrator.interruptThread(scope, { threadId, runId: reply.runId });
        return yield* invalid(
          `The builder of run ${runId} had no turn under way to take your message, so the message's own turn was stopped. The builder may have read it.`,
        );
      }),
    );
    if (!sent) continue;
    return {
      runId,
      status: found.run.status,
      text: `Sent to the agent of step "${step.name}", which reads it between its tool calls.`,
    };
  }
  return yield* invalid(
    `Run ${runId} has no builder at work that can take a message now. Only a builder takes your messages, and only while its step runs.`,
  );
});

/** Sets a wake-up: a run that sleeps, then ends, which the loop's watcher tells the dispatcher. */
const wake = Effect.fn("dispatch.wake")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput & { readonly minutes?: number | undefined; readonly text?: string | undefined },
) {
  if (input.minutes === undefined || input.text === undefined) {
    return yield* invalid("wake needs `minutes` and, in `text`, what to wake you for.");
  }
  const text = input.text.trim();
  if (text.length > WAKE_LIMIT || !oneLine(text)) {
    return yield* invalid(
      `Say what for in one line of at most ${WAKE_LIMIT} characters, none of them invisible.`,
    );
  }
  const { runId } = yield* workflows
    .start(
      "loop-dispatcher-wake",
      { projectId, minutes: input.minutes, text },
      {
        idempotencyKey: yield* newKey(wakesKey(projectId)),
        ...(yield* aboutDispatcher(projectId)),
      },
    )
    .pipe(Effect.mapError(refused));
  const run = yield* workflows
    .waitFor(runId, (now) => now.status !== "running")
    .pipe(Effect.timeoutOption(START_WAITS));
  if (Option.isNone(run)) {
    return {
      runId,
      status: "running" as const,
      text: `Not set yet: it's still starting. Read this run with \`t3_workflow\` in a few minutes: your message comes about ${input.minutes} minutes after it starts to wait.`,
    };
  }
  // Only one that sleeps is set: it ends at once when the dispatcher was turned off meanwhile, and
  // pauses when its first step fails.
  if (run.value.status !== "waiting") {
    return { runId, status: run.value.status, text: run.value.detail ?? "" };
  }
  return {
    runId,
    status: "running" as const,
    text: `You get a message in about ${input.minutes} minutes. To take it back, cancel run ${runId} with \`t3_workflow\`.`,
  };
});

/** One line under an open question of a run of the project, as the dispatcher's own advice. */
const advise = Effect.fn("dispatch.advise")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput & { readonly question?: string | undefined; readonly text?: string | undefined },
) {
  if (input.runId === undefined || input.question === undefined || input.text === undefined) {
    return yield* invalid("advise needs `runId`, `question` and `text`.");
  }
  const text = input.text.trim();
  if (text.length > ADVICE_LIMIT || !oneLine(text)) {
    return yield* invalid(
      `Advice is one line of at most ${ADVICE_LIMIT} characters, none of them invisible.`,
    );
  }
  const found = yield* workflows.get(input.runId).pipe(Effect.mapError(refused));
  if (!aboutTicketOf(found.run, projectId)) {
    return yield* invalid(`Run ${input.runId} is not about a ticket of your project.`);
  }
  const open = found.questions.find((question) => question.name === input.question);
  const advised =
    open?.asking === undefined
      ? "not_open"
      : yield* workflows
          .advise(input.runId, open.name, open.asking, text)
          .pipe(Effect.mapError(refused));
  if (advised === "not_open") {
    return yield* invalid(`Run ${input.runId} has no open question "${input.question}".`);
  }
  return {
    runId: input.runId,
    status: found.run.status,
    text: `Your advice shows under "${input.question}". The owner still answers it.`,
  };
});

export const layer = McpToolAccess.toLayer(DispatchToolkit, {
  t3_dispatch: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const projectId = yield* dispatcherProject;
      const workflows = yield* Workflows.Workflows;
      if (input.action === "propose") return { done: yield* propose(workflows, projectId, input) };
      if (input.action === "experiment") {
        return { done: yield* proposeExperiment(workflows, projectId, input) };
      }
      if (input.action === "start") return { done: yield* start(workflows, projectId, input) };
      if (input.action === "message") return { done: yield* message(workflows, projectId, input) };
      if (input.action === "wake") return { done: yield* wake(workflows, projectId, input) };
      if (input.action === "site") return { done: yield* askForSite(workflows, projectId, input) };
      if (input.action === "advise") return { done: yield* advise(workflows, projectId, input) };
      if (input.action === "ask") {
        return { done: yield* ask(workflows, projectId, input) };
      }
      return input.runId === undefined
        ? {
            open: (yield* openQuestions(workflows, projectId)).map(({ runId, title }) => ({
              runId,
              title,
            })),
          }
        : { done: yield* takeBack(workflows, projectId, input.runId) };
    }),
  ),
});
