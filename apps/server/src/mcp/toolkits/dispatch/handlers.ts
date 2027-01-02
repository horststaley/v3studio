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
import { cardOf, openCards, replacing, takeBack } from "./cards.ts";
import { aboutDispatcher, ask, oneLine } from "./questions.ts";
import {
  ADVICE_LIMIT,
  CLOSED_AS,
  closesKey,
  DispatchToolkit,
  experimentsKey,
  INPUT_LIMIT,
  INSTRUCTION_LIMIT,
  proposalsKey,
  QUESTION_TITLE_LIMIT,
  REASON_LIMIT,
  SETTLED_AS,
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

/** The actions whose card can take the place of an open one. */
const PROPOSES: ReadonlySet<string> = new Set(["propose", "close", "site", "experiment"]);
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
  readonly replaces?: string | undefined;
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
  input: ActInput & { readonly text?: string | undefined },
) {
  if (input.title === undefined) return yield* invalid("propose needs `title`.");
  const what = input.ticket === undefined ? undefined : (input.text ?? "").trim();
  if (what !== undefined && (what.length > QUESTION_TITLE_LIMIT || !oneLine(what))) {
    return yield* invalid(
      `To change a ticket, say in \`text\` what changes, in one line of at most ${QUESTION_TITLE_LIMIT} characters, none of them invisible: it is the card's title.`,
    );
  }
  const { runId } = yield* workflows
    .start(
      "loop-dispatcher-propose",
      {
        projectId,
        title: input.title,
        body: input.body ?? "",
        ...(input.ticket === undefined ? {} : { ticket: input.ticket, what }),
        ...(yield* replacing(workflows, projectId, input.replaces)),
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
      {
        projectId,
        workflow,
        title,
        body,
        input: given,
        ...(yield* replacing(workflows, projectId, input.replaces)),
      },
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
  input: ActInput & {
    readonly site?: string | undefined;
    readonly text?: string | undefined;
    readonly ssh?: boolean | undefined;
  },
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
  const ssh = input.ssh === true;
  if (ssh && DispatcherSites.isGitHub(site)) {
    return yield* invalid(
      "GitHub is never open over SSH: `git` and `gh` in your box reach it over https already.",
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
  const standing = ssh
    ? DispatcherSites.sshStandingOf(sites, site)
    : DispatcherSites.standingOf(sites, site);
  if (standing === "allowed") {
    return yield* invalid(
      `${site} is open to your box already, over ${ssh ? "SSH" : "https"} on its usual port. If it still fails, the trouble is elsewhere.`,
    );
  }
  if (standing === "refused") {
    return yield* invalid(
      `The owner said no to ${ssh ? `SSH to ${site}` : site}, which holds until they change it in the project's workflow settings. Do without it.`,
    );
  }
  const { runId } = yield* workflows
    .start(
      "loop-dispatcher-site",
      {
        projectId,
        site,
        why,
        ...(ssh ? { ssh } : {}),
        ...(yield* replacing(workflows, projectId, input.replaces)),
      },
      {
        idempotencyKey: yield* newKey(`${sitesKey(projectId)}${site}${ssh ? ":ssh" : ""}/`),
        ...(yield* aboutDispatcher(projectId)),
      },
    )
    .pipe(Effect.mapError(refused));
  return yield* askedNow(workflows, runId);
});

/** Asks the owner, on a card, to close a ticket of the project. */
const close = Effect.fn("dispatch.close")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput & { readonly as?: string | undefined; readonly text?: string | undefined },
) {
  const as = CLOSED_AS.find((one) => one === input.as);
  if (input.ticket === undefined || as === undefined || input.text === undefined) {
    return yield* invalid(
      "close needs `ticket`, its web address, `as`, Done or Cancelled, and, in `text`, why.",
    );
  }
  const why = input.text.trim();
  if (why.length > REASON_LIMIT || !oneLine(why)) {
    return yield* invalid(
      `Say why in one line of at most ${REASON_LIMIT} characters, none of them invisible.`,
    );
  }
  const { runId } = yield* workflows
    .start(
      "loop-dispatcher-close",
      {
        projectId,
        ticket: input.ticket,
        as,
        why,
        ...(yield* replacing(workflows, projectId, input.replaces)),
      },
      {
        idempotencyKey: yield* newKey(closesKey(projectId)),
        ...(yield* aboutDispatcher(projectId)),
      },
    )
    .pipe(Effect.mapError(refused));
  return yield* askedNow(workflows, runId);
});

/** What a run that asks no one came to; one whose step failed is cancelled, as nobody retries it. */
const endedNow = Effect.fn("dispatch.endedNow")(function* (
  workflows: Workflows.Workflows["Service"],
  runId: string,
  says: { readonly slow: string; readonly paused: string; readonly not: string },
) {
  const run = yield* workflows
    .waitFor(runId, (now) => ENDED.has(now.status) || now.status === "paused")
    .pipe(Effect.timeoutOption(START_WAITS));
  if (Option.isNone(run)) return { runId, status: "running" as const, text: says.slow };
  if (run.value.status === "paused") {
    yield* workflows.cancel(runId, says.paused).pipe(Effect.ignore);
    return {
      runId,
      status: "cancelled" as const,
      text: `${says.not}: ${run.value.detail ?? "a step failed"}`,
    };
  }
  return { runId, status: run.value.status, text: run.value.detail ?? "" };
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
  return yield* endedNow(workflows, runId, {
    slow: "Still checking, behind another start or waiting for the tracker. Read this run with `t3_workflow` in a few minutes: once it ends, it says whether it started the ticket's run, or why not.",
    // A start goes one at a time: one left paused would hold up every later one.
    paused: "A dispatcher's start whose step failed ends, so the next can go",
    not: "Not started",
  });
});

/** Keeps what became of faults that Aristotle's nights found, so that they aren't told again. */
const settle = Effect.fn("dispatch.settle")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput & {
    readonly as?: string | undefined;
    readonly faults?: ReadonlyArray<number> | undefined;
    readonly text?: string | undefined;
  },
) {
  const as = SETTLED_AS.find((one) => one === input.as);
  if (input.faults === undefined || as === undefined || input.text === undefined) {
    return yield* invalid(
      "settle needs `faults`, their numbers, `as`, ticket, turned down or no fault, and, in `text`, the ticket's web address or why.",
    );
  }
  const text = input.text.trim();
  if (text.length > REASON_LIMIT || !oneLine(text)) {
    return yield* invalid(
      `Put the ticket's web address or why in one line of at most ${REASON_LIMIT} characters, none of them invisible.`,
    );
  }
  const { runId } = yield* workflows
    .start(
      "loop-dispatcher-settle",
      { projectId, faults: [...new Set(input.faults)], as, text },
      {
        idempotencyKey: yield* newKey(`loop/dispatcher-settles/${projectId}/`),
        ...(yield* aboutDispatcher(projectId)),
      },
    )
    .pipe(Effect.mapError(refused));
  return yield* endedNow(workflows, runId, {
    slow: "Still settling them. Read this run with `t3_workflow` in a few minutes: once it ends, it says what it settled.",
    paused: "A dispatcher's settling whose step failed ends, as it can be asked again",
    not: "Not settled",
  });
});

const FROM =
  "This message comes from the project's dispatcher, an agent, not from the owner. It is for you alone: quote none of it in the pull request, a commit, a comment, an answer to a finding or anything else you write or submit, which others read.";
/** How to be heard once the run is at its merge, by the merge card it has open, if it does. */
const atMerge = (runId: string, questions: ReadonlyArray<{ readonly name: string }>) => {
  const card = questions.find((question) => question.name.startsWith("merge/"));
  return card === undefined
    ? `Not kept: run ${runId} is at its merge, so nothing can be fixed before it now. If it asks the owner, put what you found under its question with advise; if it merges, propose a ticket for the fix; if the owner just sent it back, send this again.`
    : `Not kept: run ${runId} already asks the owner whether to merge, and that card stays theirs. Put what you found under its question "${card.name}" with advise, one line: the owner can then send the run back with it.`;
};

/**
 * Sends a message to the agent building in a run of the project: into its turn while its step
 * runs, else kept for the run's next builder step. Only a builder: a reviewer reads without the
 * dispatcher's word, and an agent with no role may do more than it.
 */
const message = Effect.fn("dispatch.message")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput & {
    readonly text?: string | undefined;
    readonly beforeMerge?: boolean | undefined;
  },
) {
  if (input.runId === undefined || input.text === undefined || input.text.trim() === "") {
    return yield* invalid("message needs `runId` and `text`.");
  }
  const { runId, text } = input;
  const beforeMerge = input.beforeMerge === true;
  const found = yield* workflows.get(runId).pipe(Effect.mapError(refused));
  if (!aboutTicketOf(found.run, projectId)) {
    return yield* invalid(`Run ${runId} is not about a ticket of your project.`);
  }
  const threads = yield* ThreadManagementService.ThreadManagementService;
  let begun = false;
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
            message: `${FROM}${beforeMerge ? " It asks for a fix before the pull request merges." : ""}\n\n${text}`,
          })
          .pipe(
            // No turn is under way: the step is only starting, waits, or is about to end.
            Effect.catchIf(
              (error) => error.code === "thread_not_sendable",
              () => Effect.succeed(null),
            ),
          );
        if (reply === null || reply.runId === undefined) return false;
        if (reply.delivery === "steered") return true;
        begun = true;
        yield* orchestrator.interruptThread(scope, { threadId, runId: reply.runId }).pipe(
          // Another turn is the thread's by now, so this one is over.
          Effect.catchIf(
            (error) => error.code === "thread_not_interruptible",
            () => Effect.void,
          ),
        );
        return false;
      }),
    );
    if (!sent) continue;
    return {
      runId,
      status: found.run.status,
      text: `Sent to the agent of step "${step.name}", which reads it between its tool calls.`,
    };
  }
  const kept = yield* workflows
    .keepMessage(runId, { text, beforeMerge })
    .pipe(Effect.mapError(refused));
  // The turn the message started was stopped, but its agent may have begun on it.
  const read = begun ? " A builder whose step was about to end may have read it already" : "";
  const unkept = read === "" ? "" : `${read}.`;
  switch (kept) {
    case "kept":
      return {
        runId,
        status: found.run.status,
        text: `Kept: no builder at work can take it now, so the run's builder gets it at its next step${beforeMerge ? ", and the run asks for no merge before that" : ""}. Set no wake-up for it: if the run ends first, the message that tells you so has it too.${read === "" ? "" : `${read}; it gets it again.`}`,
      };
    case "merging":
      return yield* invalid(`${atMerge(runId, found.questions)}${unkept}`);
    case "full":
      return yield* invalid(
        `Not kept: too much already waits for run ${runId}'s builder. It gets all of it at its next step; send this after that.${unkept}`,
      );
    case "ended":
      return yield* invalid(`Not kept: run ${runId} has ended.${unkept}`);
    case "not_taken":
      return yield* invalid(
        `${
          found.questions.some((question) => question.name.startsWith("merge/"))
            ? atMerge(runId, found.questions)
            : `Not kept: run ${runId} keeps no messages, as it began before runs did, or only just now. Its builder takes one only while its step runs on this server, and none does now.`
        }${unkept}`,
      );
  }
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

/** Whether a question names a choice its card can send the advice under it with (`data.advice`). */
const sendsAdvice = (request: unknown) =>
  typeof (request as { readonly data?: { readonly advice?: { readonly choice?: unknown } } } | null)
    ?.data?.advice?.choice === "string";

/** One line under an open question of a run of the project, or a card of the dispatcher's own. */
const advise = Effect.fn("dispatch.advise")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput & { readonly question?: string | undefined; readonly text?: string | undefined },
) {
  if (input.runId === undefined || input.question === undefined || input.text === undefined) {
    return yield* invalid("advise needs `runId`, `question` and `text`.");
  }
  const text = input.text.trim();
  if (!oneLine(text)) {
    return yield* invalid("Advice is one line, with no invisible characters.");
  }
  const found = yield* workflows.get(input.runId).pipe(Effect.mapError(refused));
  if (!aboutTicketOf(found.run, projectId) && cardOf(found.run, projectId) === undefined) {
    return yield* invalid(
      `Run ${input.runId} is not about a ticket of your project, nor a card of yours.`,
    );
  }
  const open = found.questions.find((question) => question.name === input.question);
  const most = open !== undefined && sendsAdvice(open.request) ? INSTRUCTION_LIMIT : ADVICE_LIMIT;
  if (text.length > most) {
    return yield* invalid(`Advice under this question is at most ${most} characters.`);
  }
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
      if (input.replaces !== undefined && !PROPOSES.has(input.action)) {
        return yield* invalid("Only propose, close, site and experiment take `replaces`.");
      }
      if (input.action === "propose") return { done: yield* propose(workflows, projectId, input) };
      if (input.action === "experiment") {
        return { done: yield* proposeExperiment(workflows, projectId, input) };
      }
      if (input.action === "start") return { done: yield* start(workflows, projectId, input) };
      if (input.action === "message") return { done: yield* message(workflows, projectId, input) };
      if (input.action === "wake") return { done: yield* wake(workflows, projectId, input) };
      if (input.action === "site") return { done: yield* askForSite(workflows, projectId, input) };
      if (input.action === "close") return { done: yield* close(workflows, projectId, input) };
      if (input.action === "settle") return { done: yield* settle(workflows, projectId, input) };
      if (input.action === "advise") return { done: yield* advise(workflows, projectId, input) };
      if (input.action === "ask") {
        return { done: yield* ask(workflows, projectId, input) };
      }
      return input.runId === undefined
        ? {
            open: (yield* openCards(workflows, projectId)).map(({ runId, title }) => ({
              runId,
              title,
            })),
          }
        : { done: yield* takeBack(workflows, projectId, input.runId) };
    }),
  ),
});
