import {
  OrchestratorMcpFailure,
  WorkflowReferenceKind,
  type WorkflowRun,
  type ProjectId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";

import * as DispatcherSites from "../../../workflows/dispatcherSites.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { aboutDispatcher, ask, oneLine, openQuestions, takeBack } from "./questions.ts";
import {
  DispatchNotes,
  DispatchRetries,
  DispatchToolkit,
  NOTES_KEPT,
  notesHistoryKey,
  notesKey,
  proposalsKey,
  ADVICE_LIMIT,
  REASON_LIMIT,
  sitesKey,
  RETRIES,
  retriesKey,
} from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const refused = (error: Workflows.WorkflowError) => invalid(error.message);

/** Whether `run` is about a ticket of `projectId`, as the ticket workflow's subject says. */
const aboutProject = (run: WorkflowRun, projectId: string) => {
  const subject = run.subject;
  if (subject === undefined || subject.kind !== WorkflowReferenceKind.issue) return false;
  const address = subject.address;
  return (
    address !== null &&
    typeof address === "object" &&
    !Array.isArray(address) &&
    (address as { readonly projectId?: unknown }).projectId === projectId
  );
};

const shown = (run: WorkflowRun) => ({
  runId: run.runId,
  title: run.title,
  status: run.status,
  detail: run.detail,
  pauses: run.pauses,
  ticket: run.subject === undefined ? null : { title: run.subject.title, url: run.subject.url },
  startedAt: run.startedAt,
  endedAt: run.endedAt,
});

const decodeNotes = Schema.decodeUnknownOption(DispatchNotes);
const decodeHistory = Schema.decodeUnknownOption(Schema.Array(DispatchNotes));
const decodeRetries = Schema.decodeUnknownOption(DispatchRetries);

/** The project of the dispatcher calling, which every action is held to. */
const dispatcherProject = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread?.workflowRole !== "dispatcher") {
    return yield* invalid("Only a project's dispatcher thread can use this tool.");
  }
  const { caller } = yield* loadCaller();
  if (caller === undefined)
    return yield* invalid("Only a project's dispatcher thread can use this tool.");
  return caller.projectId;
});

const storedValue = (workflows: Workflows.Workflows["Service"], key: string) =>
  workflows.stored(key).pipe(
    Effect.mapError(refused),
    Effect.map((entries) => entries.find((entry) => entry.key === key)?.value),
  );

/**
 * The warden's refusal of a spend that would pass the project's limit for the day, as
 * `loop/warden/src/warden.rs` words it. A step that failed so would fail the same way again.
 */
export const SPENDING_REFUSED = /has spent \d+ of its \d+ today; \d+ more would pass it/;

const ENDED: ReadonlySet<string> = new Set(["completed", "stopped", "skipped", "cancelled"]);
/** How long a start is waited for, before the dispatcher is told to look again. */
const START_WAITS = "1 minute";

/**
 * Retries go one at a time, so two at once never both pass a step's count: it is read, then
 * written, in the store.
 */
const retrying = Semaphore.makeUnsafe(1);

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
      { idempotencyKey: yield* newKey(`loop/dispatcher-starts/${projectId}/`) },
    )
    .pipe(Effect.mapError(refused));
  const run = yield* workflows
    .waitFor(runId, (now) => ENDED.has(now.status) || now.status === "paused")
    .pipe(Effect.timeoutOption(START_WAITS));
  if (Option.isNone(run)) {
    return {
      runId,
      status: "running" as const,
      text: "Still checking, behind another start or waiting for the tracker. If the ticket's run isn't among your runs in a few minutes, start it again: a start that ends says why it didn't.",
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

/** Runs a paused run's failed step again, at most `RETRIES` times a step. */
const retry = Effect.fn("dispatch.retry")(function* (
  workflows: Workflows.Workflows["Service"],
  projectId: string,
  input: ActInput,
) {
  if (input.runId === undefined) return yield* invalid("retry needs `runId`.");
  const runId = input.runId;
  const found = yield* workflows.get(runId).pipe(Effect.mapError(refused));
  if (!aboutProject(found.run, projectId)) {
    return yield* invalid(`Run ${runId} is not about a ticket of your project.`);
  }
  if (found.run.status !== "paused") {
    return yield* invalid(`Run ${runId} is ${found.run.status}, not paused: nothing to retry.`);
  }
  if (found.questions.length > 0) {
    return yield* invalid(`Run ${runId} waits on the owner's answer: the owner decides.`);
  }
  // Every failed step runs again on a resume, reviewers side by side included: each counts.
  const failed = [
    ...new Map(
      found.steps.filter((one) => one.status === "failed").map((one) => [one.name, one]),
    ).values(),
  ];
  if (failed.length === 0) return yield* invalid(`Run ${runId} has no failed step to retry.`);
  const spent = failed.find((one) => SPENDING_REFUSED.test(one.detail ?? ""));
  if (spent !== undefined || SPENDING_REFUSED.test(found.run.detail ?? "")) {
    const name = (spent ?? failed[0]!).name;
    return yield* invalid(
      `Not retried: step "${name}" failed because the project has spent all the owner allows it today, so it would fail again. This didn't use one of its ${RETRIES} retries. Once the owner raises the limit, or after midnight UTC, the owner can resume it.`,
    );
  }
  const key = retriesKey(projectId, runId);
  const before = yield* storedValue(workflows, key);
  const counts = before === undefined ? {} : Option.getOrElse(decodeRetries(before), () => ({}));
  const spentOut = failed.find((one) => (counts[one.name] ?? 0) >= RETRIES);
  if (spentOut !== undefined) {
    return yield* invalid(
      `Not retried: step "${spentOut.name}" of run ${runId} was retried ${RETRIES} times already, so the owner decides now.`,
    );
  }
  const next = Object.fromEntries(failed.map((one) => [one.name, (counts[one.name] ?? 0) + 1]));
  // Counted before they run again, so a retry that fails to start still counts.
  yield* workflows.storeSet(key, { ...counts, ...next }).pipe(Effect.mapError(refused));
  yield* workflows.resume(runId).pipe(Effect.mapError(refused));
  const each = failed.map(
    (one) =>
      `"${one.name}"${failed.length === 1 ? "" : ` (retry ${next[one.name]} of ${RETRIES})`}`,
  );
  return {
    runId,
    status: "running" as const,
    text:
      failed.length === 1
        ? `Running step ${each[0]} again, retry ${next[failed[0]!.name]} of ${RETRIES}.`
        : `Running steps ${each.join(" and ")} again.`,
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
  if (!aboutProject(found.run, projectId)) {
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
  t3_dispatch: McpToolAccess.either(
    (input) => input.action === "runs" || input.action === "run" || input.action === "notes",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const projectId = yield* dispatcherProject;
        const workflows = yield* Workflows.Workflows;
        if (input.action === "notes") {
          const value = yield* storedValue(workflows, notesKey(projectId));
          return { notes: value === undefined ? null : Option.getOrNull(decodeNotes(value)) };
        }
        if (input.action === "runs") {
          // Every run on the server is listed newest first; the project's are those about its tickets.
          const runs = yield* workflows
            .list({ ...(input.status === undefined ? {} : { status: input.status }), limit: 500 })
            .pipe(Effect.mapError(refused));
          return {
            runs: runs
              .filter((run) => aboutProject(run, projectId))
              .slice(0, input.limit ?? 50)
              .map(shown),
          };
        }
        if (input.runId === undefined) return yield* invalid("This action needs `runId`.");
        const found = yield* workflows.get(input.runId).pipe(Effect.mapError(refused));
        if (!aboutProject(found.run, projectId)) {
          return yield* invalid(`Run ${input.runId} is not about a ticket of your project.`);
        }
        return {
          run: shown(found.run),
          steps: found.steps.map((step) => ({
            name: step.name,
            status: step.status,
            attempts: step.attempts,
            detail: step.detail,
          })),
          questions: found.questions.map((question) => {
            const request = question.request;
            const title =
              request !== null && typeof request === "object" && !Array.isArray(request)
                ? (request as { readonly title?: unknown }).title
                : undefined;
            return { name: question.name, title: typeof title === "string" ? title : null };
          }),
        };
      }),
    ),
    McpToolAccess.writes((input) =>
      Effect.gen(function* () {
        const projectId = yield* dispatcherProject;
        const workflows = yield* Workflows.Workflows;
        if (input.action === "propose")
          return { done: yield* propose(workflows, projectId, input) };
        if (input.action === "start") return { done: yield* start(workflows, projectId, input) };
        if (input.action === "retry") {
          return { done: yield* retrying.withPermits(1)(retry(workflows, projectId, input)) };
        }
        if (input.action === "site")
          return { done: yield* askForSite(workflows, projectId, input) };
        if (input.action === "advise") return { done: yield* advise(workflows, projectId, input) };
        if (input.action === "ask") {
          return { done: yield* ask(workflows, projectId, input, aboutProject) };
        }
        if (input.action === "withdraw") {
          return input.runId === undefined
            ? { runs: (yield* openQuestions(workflows, projectId)).map(shown) }
            : { done: yield* takeBack(workflows, projectId, input.runId) };
        }
        if (input.text === undefined) return yield* invalid("notes_set needs `text`.");
        const before = yield* storedValue(workflows, notesKey(projectId));
        const earlier = yield* storedValue(workflows, notesHistoryKey(projectId));
        const history =
          earlier === undefined ? [] : Option.getOrElse(decodeHistory(earlier), () => []);
        const previous = before === undefined ? Option.none() : decodeNotes(before);
        if (Option.isSome(previous)) {
          yield* workflows
            .storeSet(notesHistoryKey(projectId), [previous.value, ...history].slice(0, NOTES_KEPT))
            .pipe(Effect.mapError(refused));
        }
        const notes = { text: input.text, savedAt: DateTime.formatIso(yield* DateTime.now) };
        yield* workflows.storeSet(notesKey(projectId), notes).pipe(Effect.mapError(refused));
        return { notes };
      }),
    ),
  ),
});
