// The loop's ticket run: one run per ticket, from a ticket labelled for the loop to its PR
// merged at the head the warden gated. `loop-intake` starts it for a new ticket and `loop-sweep`
// for any it missed. Everything that touches the world happens in a step or an agent step; the
// body only decides from what they journaled.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import type { WorkflowMergeChange } from "@t3tools/contracts/workflow";

import {
  answersTo,
  builderBrief,
  changeOf,
  dispatchBrief,
  type Earlier,
  type FailedChecks,
  fixBrief,
  type Instruction,
  point,
  type Review,
  reviewerBrief,
  type SendBack,
  type Settled,
  type Ticket,
  written,
} from "./lib/briefs.ts";
import * as cards from "./lib/cards.ts";
import { checkPictures } from "./lib/checkPictures.ts";
import {
  type AfterReviews,
  afterReviews,
  approves,
  asksSooner,
  branchesOf,
  branchOf,
  movesToStarted,
  named,
  notOurs,
  picturesHold,
  whoSaw,
  prName,
  roundStands,
} from "./lib/decide.ts";
import { dispatcherWorkflow } from "./lib/dispatcher.ts";
import {
  approvalOf,
  approvedNow,
  dispatcherActions,
  followsTicket,
} from "./lib/dispatcherActions.ts";
import { takeBackUnowned } from "./lib/dispatcherQuestions.ts";
import { experimentWorkflow } from "./lib/experiment.ts";
import { FOLDS } from "./lib/folds.ts";
import * as github from "./lib/github.ts";
import * as keys from "./lib/keys.ts";
import { loginWorkflow } from "./lib/loginUse.ts";
import * as messages from "./lib/messages.ts";
import { nightWorkflows } from "./lib/nights.ts";
import { paidExperiments } from "./lib/paidExperiment.ts";
import { packageSearch } from "./lib/projectPackages.ts";
import { projectProposal } from "./lib/projectProposal.ts";
import { workspaceRebuild } from "./lib/projectRebuild.ts";
import { projectSetupWorkflow } from "./lib/projectSetup.ts";
import * as proof from "./lib/proof.ts";
import * as proving from "./lib/proving.ts";
import { rootCommandWorkflow } from "./lib/rootCommand.ts";
import {
  LOOP,
  loadMachine,
  type Project,
  Project as ProjectSchema,
  dispatchersOf,
  loopStarts,
  projectsOn,
  readProject,
  span,
} from "./lib/projects.ts";
import {
  Built,
  CheckPictures,
  Ci,
  Dispatch,
  Fixed,
  Gate,
  Landed,
  PicturesCheck,
  Pull,
  Reviewed,
  TicketFacts,
  LateVerdict,
  Verdict,
} from "./lib/schemas.ts";
import { cardPoints } from "./lib/summary.ts";
import { reviewsIn } from "./lib/tellDispatcher.ts";
import * as ticketChange from "./lib/ticketChange.ts";
import * as warden from "./lib/warden.ts";
import * as words from "./lib/words.ts";

const {
  workflow,
  step,
  agent,
  sleep,
  title,
  subject,
  stop,
  skip,
  start,
  runs,
  store,
  issues,
  pictures,
  keepPictures,
  every,
  Issue,
  Tick,
} = T3;

const { kept, saved } = words;

/** In how many milliseconds a round looks again whether its PR conflicts, and how often it does before it slows. */
const SOON = 10_000;
const SOON_LOOKS = 6;

/** The checks that failed on `head` as `ci` read them, which go to the builder beside findings. */
const failedOn = (head: string, ci: Ci): FailedChecks | undefined =>
  ci.head !== head || ci.failing.length === 0 ? undefined : { failing: ci.failing, logs: ci.logs };

/** The warden's policies and gate name a run by its workflow. */
const WORKFLOW = "loop-ticket";
const loop = T3.settings("loop", LOOP);
const entries = Object.entries(projectsOn(loop));

const TicketRun = Schema.Struct({
  project: Schema.String,
  issue: Issue,
  /** Which of the ticket's runs this is, once a dispatcher starts it again; absent, the first. */
  attempt: Schema.optional(Schema.Number),
});

/**
 * The one project entry a ticket is for: the first whose V3 Studio project and labels it has.
 * Intake and the sweep both pick by it, so no ticket gets a run under two entries.
 */
const entryFor = (projects: ReturnType<typeof projectsOn>, issue: Issue) => {
  const labels = new Set(issue.labels.map((label) => label.name));
  return Object.entries(projects).find(
    ([, entry]) =>
      entry.project === issue.projectId && entry.labels.every((label) => labels.has(label)),
  )?.[0];
};
type Issue = typeof Issue.Type;

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const failure = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

const worktreesOf = (runId: string) =>
  store.entry(keys.worktrees(runId), Schema.Array(Schema.String));

/**
 * Keeps the worktree the server made for an agent's thread, for the run's cleanup: never a path
 * the agent named, which could be another run's or the owner's. Inside a step only.
 */
const remember = (runId: string, thread: { readonly worktree?: string | undefined }) =>
  worktreesOf(runId).update((kept) => {
    const all = new Set(Option.getOrElse(kept, () => []));
    if (thread.worktree !== undefined) all.add(thread.worktree);
    return [...all];
  });

const ticketFacts = (issue: Issue) =>
  Effect.map(issues.read(issue), (detail): TicketFacts => ({
    key: detail.key,
    displayKey: detail.displayKey,
    title: detail.title,
    url: detail.url,
    body: detail.body,
    closed: detail.state.category === "closed",
  }));

const commentedOf = (runId: string) =>
  store.entry(keys.commented(runId), Schema.Array(Schema.String));

/**
 * Posts `body` on the ticket at most once, however often the step runs. The tracker shows one
 * page of comments, so a marker posted before a crash or a lost reply could hide beyond it: the
 * run notes the comment before posting it, and a post that failed is not tried again.
 */
const commentOnce = Effect.fn("commentOnce")(function* (
  issue: Issue,
  runId: string,
  name: string,
  body: string,
) {
  const noted = commentedOf(runId);
  const posted: ReadonlyArray<string> = Option.getOrElse(yield* noted.get, () => []);
  if (posted.includes(name)) return;
  const marker = keys.commentMarker(runId, name);
  const detail = yield* issues.read(issue);
  if (detail.comments.some((entry) => entry.body.includes(marker))) return;
  yield* noted.update((kept) => [...Option.getOrElse(kept, () => []), name]);
  yield* issues.comment(issue, `${body}\n\n${marker}`);
});

/**
 * Removes the run's boxes and the checkouts its agents worked in, once it ends. It reads only the
 * settings it needs, and forgets the checkouts only once they are cleaned.
 */
const cleanup = Effect.fn("cleanup")(function* (
  payload: typeof TicketRun.Type,
  end: { readonly id: string },
) {
  yield* commentedOf(end.id).delete;
  yield* messages.atEnd(end.id);
  yield* followsTicket(end.id).delete;
  yield* store.entry(keys.proofStarts(end.id), Schema.Array(Schema.String)).delete;
  yield* store.entry(keys.lastChecksAsked(end.id), Schema.String).delete;
  yield* store.entry(keys.proofLooks(end.id), Schema.Record(Schema.String, Schema.Number)).delete;
  yield* proving.leaveTurns(end.id);
  const kept = worktreesOf(end.id);
  const paths = Option.getOrElse(yield* kept.get, () => []);
  const read = yield* Effect.result(Effect.try({ try: loadMachine, catch: failure }));
  const settings = read._tag === "Success" ? read.success : undefined;
  const project = settings?.projects[payload.project];
  // Settings that can't be read keep the record, for a cleanup by hand.
  if (settings === undefined || project === undefined) return;
  // On a linked machine nothing here can clean them: the record stays, for a cleanup there.
  if (project.environment !== undefined) return;
  const boxes = settings.boxes;
  const boxed = yield* Effect.result(
    boxes === undefined
      ? Effect.void
      : Effect.tryPromise({ try: () => exec(boxes, ["clean", end.id]), catch: failure }),
  );
  const checkout = project.checkout;
  const worktrees = project.worktrees;
  const removed = yield* Effect.result(
    checkout === undefined || worktrees === undefined
      ? Effect.void
      : Effect.gen(function* () {
          const folder = NodePath.resolve(worktrees);
          const listed = yield* Effect.tryPromise({
            try: () => exec("git", ["-C", checkout, "worktree", "list", "--porcelain"]),
            catch: failure,
          });
          // `git worktree list --porcelain`: one block per worktree, its path and its branch.
          const listedWorktrees = listed.stdout.split("\n\n").map((block) => {
            const lines = block.split("\n");
            const field = (name: string) =>
              lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
            return { path: field("worktree"), branch: field("branch") };
          });
          const known = new Set(listedWorktrees.map((listedTree) => listedTree.path));
          // An agent that never returned left no path; the builder's checkout is on the run's
          // branch, so it is found by that.
          const onBranch = listedWorktrees
            .filter(
              (listedTree) =>
                listedTree.branch === `refs/heads/${branchOf(payload.issue, payload.attempt)}`,
            )
            .flatMap((listedTree) => (listedTree.path === undefined ? [] : [listedTree.path]));
          // Only a worktree of the project's checkout, directly in its worktrees folder.
          for (const path of new Set([...paths, ...onBranch])) {
            if (
              path !== NodePath.resolve(path) ||
              NodePath.dirname(path) !== folder ||
              !known.has(path)
            )
              continue;
            yield* Effect.tryPromise({
              try: () => exec("git", ["-C", checkout, "worktree", "remove", "--force", path]),
              catch: failure,
            });
          }
        }),
  );
  if (boxed._tag === "Failure") return yield* Effect.fail(boxed.failure);
  if (removed._tag === "Failure") return yield* Effect.fail(removed.failure);
  yield* kept.delete;
});

const builderOf = (p: Project) => ({
  role: "builder" as const,
  project: p.project,
  ...(p.environment === undefined ? {} : { environment: p.environment }),
  model: p.builder,
  timeout: span(p.timeouts.build),
});

export const ticket = workflow(
  WORKFLOW,
  {
    version: 1,
    title: "Ticket",
    description: "Builds one ticket's change, has it reviewed, and merges its pull request.",
    outcome: (ended: { readonly pr: string }) => `Merged ${ended.pr}`,
    payload: TicketRun,
    asks: cards.ASKS,
    onEnd: cleanup,
  },
  Effect.fn(function* ({ project: name, issue, attempt = 1 }, run) {
    yield* title(`${issue.displayKey} ${issue.title}`);
    yield* subject(issue);
    const p = yield* step(
      "project",
      { returns: ProjectSchema, label: { title: "Reading the project's settings", ...kept } },
      // First of all, so a message is kept from here on.
      Effect.andThen(messages.open(run.id), readProject(loop, name)),
    );
    // Only their names, for the warden's gate. It reads what V3 Studio shows of a step, which cuts
    // a long result short, and the settings above hold whole briefs. A run from before this step
    // takes it as it next goes on, from the settings it started with.
    yield* step(
      "reviewers",
      {
        returns: Schema.Array(Schema.String),
        label: { title: "Noting the run's reviewers", ...kept },
      },
      Effect.succeed(p.reviewers.map((reviewer) => reviewer.name)),
    );
    const facts = yield* step(
      "ticket",
      { returns: TicketFacts, label: { title: "Reading the ticket", ...kept } },
      Effect.gen(function* () {
        // Read before the ticket, so a Yes kept in between counts as newer than what is read.
        const approval = yield* approvalOf(name, issue).get;
        const read = yield* ticketFacts(issue);
        yield* followsTicket(run.id).set(true);
        return {
          ...read,
          messages: true as const,
          beside: true as const,
          approval: Option.getOrNull(Option.map(approval, (yes) => yes.at)),
        };
      }),
    );
    const builder = words.agentWord(p.builder, "The builder");
    const planner = words.agentWord(p.dispatch, "The planner");
    const reviewerWord = words.reviewerWords(p.reviewers);
    if (facts.closed) return yield* skip(`${facts.displayKey} is closed`);
    const at = { repo: p.repo, base: p.base };
    // The text every agent gets, until a look finds one the owner approved since.
    let ticketText: Ticket = {
      displayKey: facts.displayKey,
      title: facts.title,
      url: facts.url,
      body: facts.body,
    };

    const dispatch = yield* agent("dispatch", {
      role: "dispatch",
      project: p.project,
      ...(p.environment === undefined ? {} : { environment: p.environment }),
      ...(p.dispatch === undefined ? {} : { model: p.dispatch }),
      workspace: { type: "worktree", baseRef: p.base, startFromOrigin: true },
      brief: dispatchBrief(p.templates, ticketText, {
        ...at,
        proves: p.prove !== undefined && p.aristotle !== undefined,
      }),
      returns: Dispatch,
      timeout: span(p.timeouts.dispatch),
      label: {
        title: `${planner} is reading the ticket`,
        task: words.planTask(ticketText),
        outcome: (read) =>
          read.decision === "build"
            ? `${planner} planned the work`
            : `${planner} declined it: ${read.reason}`,
      },
    });
    yield* step(
      "dispatch/kept",
      { returns: Schema.Void, label: saved },
      remember(run.id, dispatch.thread),
    );
    if (dispatch.value.decision === "decline") {
      yield* step(
        "declined",
        {
          returns: Schema.Void,
          label: { title: "Saying why on the ticket", outcome: () => "Said why on the ticket" },
        },
        commentOnce(
          issue,
          run.id,
          "declined",
          `The loop won't build this: ${dispatch.value.reason}`,
        ),
      );
      return yield* stop(`declined: ${dispatch.value.reason}`);
    }

    // Your Yes to the ticket as the run read it and as it still reads, given to its dispatcher's
    // proposal while that dispatcher is on, or a permit for the workflow on the repo picks the
    // ticket up; without either, you do. With the dispatcher off, the loop asks as it did before
    // it had one.
    const permitted = yield* step(
      "pickup/check",
      {
        returns: Schema.Boolean,
        label: {
          title: "Looking for your Yes or a permit to pick it up",
          outcome: (allowed) =>
            attempt > 1
              ? allowed
                ? "Your Yes lets the loop pick it up again"
                : "You haven't said yes to it as it reads now, so it asks you"
              : allowed
                ? "Your Yes or a permit lets the loop pick it up"
                : "No permit, so it asks you",
          ...kept,
        },
      },
      // Settings that can't be read now count as off: the loop asks, as it would without one.
      Effect.sync(() => {
        try {
          return dispatchersOf(loop)[name]?.on === true;
        } catch {
          return false;
        }
      }).pipe(
        Effect.flatMap((on) => (on ? approvedNow(name, issue, facts) : Effect.succeed(false))),
        // A permit never picks a ticket up a second time: a Yes that no longer fits asks you.
        Effect.filterOrElse(
          (approved) => approved || attempt > 1,
          () =>
            warden.allows(p.warden, {
              run: run.id,
              principal: WORKFLOW,
              action: "run_workflow",
              repo: p.repo,
            }),
        ),
      ),
    );
    if (!permitted) {
      const pickup = yield* cards.pickup(
        "pickup",
        {
          ticket: facts.displayKey,
          title: facts.title,
          repo: p.repo,
          plan: dispatch.value.plan,
          timeout: span(p.timeouts.question),
        },
        { title: "Asks you whether to pick it up" },
      );
      if (pickup === "decline") return yield* stop("the owner didn't pick it up");
      if (pickup === "always") {
        const permit = yield* cards.permit(
          "permit/pickup",
          {
            title: `Let the loop pick up every ticket of ${p.repo} without asking?`,
            policy: cards.pickupPolicy(WORKFLOW, p.repo),
            timeout: span(p.timeouts.question),
          },
          { title: "Asks you for a standing permit" },
        );
        if (permit === "unaskable") {
          yield* step(
            "permit/pickup/unaskable",
            {
              returns: Schema.Void,
              label: {
                title: "Saying on the ticket why no permit can be asked",
                outcome: () => "Said on the ticket why no permit can be asked",
              },
            },
            commentOnce(
              issue,
              run.id,
              "permit/pickup/unaskable",
              `The loop can't ask for a standing permit for ${p.repo}: a permit question can't show its policy as written. It will ask to pick up each ticket.`,
            ),
          );
        }
        if (permit === "permit") {
          yield* step(
            "permit/pickup/add",
            {
              returns: Schema.Struct({
                added: Schema.Boolean,
                reasons: Schema.Array(Schema.String),
              }),
              retry: { times: 3, schedule: Schedule.exponential("10 seconds") },
              label: {
                title: "Adding the permit",
                outcome: (added) =>
                  added.added
                    ? "The server added the permit"
                    : { text: "The server didn't add the permit", points: added.reasons },
              },
            },
            warden.permit(p.warden, { run: run.id, question: "permit/pickup" }),
          );
        }
      }
    }

    // Picked up: moved once, before the build. A tracker that still refuses after the retries
    // leaves its reason in the step's result, and the build goes on.
    const started = p.started;
    if (started !== undefined) {
      yield* step.try(
        "started",
        {
          returns: Schema.Void,
          retry: { times: 3, schedule: Schedule.exponential("1 second") },
          // Only a tracker that refused is worth a row: the build goes on either way.
          label: {
            title: `Marking the ticket ${started}`,
            outcome: (moved) =>
              moved.outcome === "failed"
                ? `Couldn't mark the ticket ${started}: ${moved.reason}`
                : undefined,
            bookkeeping: (moved) => moved.outcome === "done",
          },
        },
        Effect.flatMap(issues.read(issue), (detail) =>
          movesToStarted(detail, started, p.done) ? issues.setState(issue, started) : Effect.void,
        ),
      );
    }

    const branch = branchOf(issue, attempt);
    // An earlier run's pull request stays open, untouched; it says where the ticket is built now.
    if (attempt > 1) {
      yield* step.try(
        "earlier",
        {
          returns: Schema.Array(Schema.Number),
          retry: { times: 3, schedule: Schedule.exponential("10 seconds") },
          label: {
            title: "Looking for an earlier run's open pull request",
            outcome: words.earlierOutcome,
            bookkeeping: (left) => left.outcome === "done" && left.value.length === 0,
          },
        },
        Effect.gen(function* () {
          const branches = branchesOf(issue, attempt - 1);
          const open = (yield* github.pullsFrom(p.github, p.repo, branches)).filter(
            (pull) => pull.state === "open",
          );
          for (const pull of open) {
            yield* github.comment(
              p.github,
              p.repo,
              pull.number,
              `The loop is building ${facts.displayKey} again, in the ticket's run ${attempt}, on the branch \`${branch}\`, which gets a pull request of its own. This one stays as it is: close it if the new one replaces it.`,
              keys.commentMarker(run.id, "earlier"),
            );
          }
          return open.map((pull) => pull.number);
        }),
      );
    }
    // How many points each round that asked for changes raised.
    const tally: Array<{ round: number; points: number }> = [];
    // The owner's instructions, from their answers to the run's questions: every later agent gets
    // them. A replay rebuilds them from the journaled answers.
    const instructions: Array<Instruction> = [];
    // What the builder can't settle from its box, and the owner answered.
    const settled: Array<Settled> = [];
    const beside = facts.beside === true;
    let approval = facts.approval;
    /**
     * Looks, in step `at`, whether the owner approved a newer text of the ticket, which every
     * agent from then on gets; true if so. At the merge, `merge` says whether they said yes to it.
     */
    const ticketChanged = Effect.fn("ticketChanged")(function* (
      at: string,
      round: number,
      merge?: { readonly approved: boolean },
    ) {
      if (approval === undefined) return false;
      const has = ticketText;
      const known = approval;
      const changeTo = (now: { readonly title: string; readonly body: string }) =>
        changeOf(has, now, round);
      const { changed } = yield* step(
        at,
        {
          returns: ticketChange.Look,
          label: {
            title: "Looking for a change to the ticket",
            ...(round === 0 ? {} : { group: words.round(round) }),
            outcome: words.lookOutcome(changeTo, merge),
            bookkeeping: (found) => found.changed === null && !found.edited,
          },
        },
        ticketChange.look({
          loop,
          name,
          issue,
          run: { id: run.id, title: `${issue.displayKey} ${issue.title}` },
          has,
          known,
          merging: merge?.approved === true ? round : undefined,
        }),
      );
      if (changed === null) return false;
      const { at: kept, answered, ...now } = changed;
      approval = kept;
      const before = instructions.filter((one) => one.at === undefined || one.at < answered);
      const change = changeOf(has, now, round, before.length);
      ticketText = { ...has, ...now, changes: [...(has.changes ?? []), change] };
      // The points so far were about the text before.
      tally.length = 0;
      return true;
    });

    /**
     * The brief of builder step `name`, with what the project's dispatcher told the builder since
     * its last step; once the step starts its job again, also with what came in between.
     */
    const briefed = Effect.fn("briefed")(function* (
      name: string,
      brief: (told: ReadonlyArray<messages.Message>) => string,
      round = 0,
    ) {
      yield* ticketChanged(`${name}/ticket`, round);
      if (facts.messages !== true) return { brief: brief([]) };
      const told = yield* step(
        `${name}/messages`,
        {
          returns: Schema.Array(messages.Message),
          label: {
            title: "Messages from the dispatcher",
            ...(round === 0 ? {} : { group: words.round(round) }),
            outcome: words.messagesOutcome,
            bookkeeping: (given) => given.length === 0,
          },
        },
        messages.give(run.id, name),
      );
      return {
        brief: brief(told),
        rebrief: Effect.orDie(Effect.map(messages.give(run.id, name), brief)),
      };
    });
    const asksProof = proving.askedFor(dispatch.value.proof);
    const proofs = proving.proofsOf(p, {
      runId: run.id,
      asked: asksProof,
      ticket: () => ticketText,
      branch,
      instructions,
      builder,
      remember: (thread) => remember(run.id, thread),
    });
    // The run the ticket asks for before the build, whose results the builder and reviewers get.
    const asksSpec = proving.askedFor(dispatch.value.spec);
    const spec =
      proofs === undefined || asksSpec === undefined
        ? undefined
        : yield* proving.beforeBuild(proofs, asksSpec);
    const build = {
      ...at,
      branch,
      plan: dispatch.value.plan,
      screens: p.pictures?.paths,
      check: p.pictures?.check,
      spec,
      proves: proofs === undefined ? undefined : asksProof && proof.toldFiles(asksProof.files),
      nightly: p.prove?.each === "night",
    };
    const built = yield* agent("build", {
      ...builderOf(p),
      workspace: { type: "worktree", baseRef: p.base, branch, startFromOrigin: true },
      ...(yield* briefed("build", (told) =>
        builderBrief(p.templates, ticketText, build, [], told),
      )),
      returns: Built,
      label: {
        title: `${builder} is building it`,
        task: words.buildTask(ticketText),
        outcome: () => `${builder} built it`,
      },
    });
    yield* step(
      "build/kept",
      { returns: Schema.Void, label: saved },
      Effect.andThen(remember(run.id, built.thread), messages.finish(run.id, "build")),
    );
    const opened = yield* step(
      "pr",
      {
        returns: Pull,
        label: {
          title: "Reading the pull request",
          outcome: (pull) => `Opened pull request #${pull.number}`,
        },
      },
      github.readPull(p.github, p.repo, built.value.pr),
    );
    const stranger = notOurs(opened, { ...at, branch });
    if (stranger !== undefined) return yield* stop(stranger);
    const number = opened.number;
    const pr = prName(p.repo, number);
    yield* step(
      "ticket/pr",
      { returns: Schema.Void, label: { title: "Linking the pull request on the ticket", ...kept } },
      commentOnce(issue, run.id, "ticket/pr", `The loop opened ${opened.url} for this.`),
    );

    /** Stops the run, saying why on the PR. */
    const stopWith = (reason: string, at: string) =>
      Effect.andThen(
        step(
          `said/${at}`,
          {
            returns: Schema.Void,
            label: { title: "Saying on the pull request why the loop stopped", ...kept },
          },
          github.comment(
            p.github,
            p.repo,
            number,
            `The loop stopped: ${reason}`,
            keys.commentMarker(run.id, `said/${at}`),
          ),
        ),
        stop(reason),
      );

    /** Sends work back from `head` to the builder, in a new builder thread on the PR's branch. */
    const sendBack = Effect.fn("sendBack")(function* (
      name: string,
      why: SendBack,
      round: number,
      head: string,
    ) {
      const group = words.round(round);
      const who = (reviewer: string) => reviewerWord.get(reviewer) ?? reviewer;
      const last = p.last_checks;
      // Whoever put it on: no push may start the costly checks, which run on a version about to merge.
      if (last !== undefined) {
        yield* step(
          `${name}/label`,
          {
            returns: Schema.Void,
            retry: { times: 3, schedule: Schedule.exponential("10 seconds") },
            label: { title: "Taking the last checks' label off", group, ...kept },
          },
          github.takeLabelOff(p.github, p.repo, number, last.label),
        );
      }
      const fixed = yield* agent(name, {
        ...builderOf(p),
        workspace: { type: "worktree", baseRef: branch, startFromOrigin: true },
        ...(yield* briefed(
          name,
          (told) =>
            fixBrief(
              p.templates,
              ticketText,
              { ...build, pr: number, settled: beside ? settled : undefined },
              why,
              instructions,
              told,
            ),
          round,
        )),
        returns: Fixed,
        label: {
          title: words.fixTitle(builder, why),
          task: words.fixTask(why, who),
          group,
          outcome: words.fixOutcome(builder, why, head, who),
        },
      });
      yield* step(
        `${name}/kept`,
        { returns: Schema.Void, label: saved },
        Effect.andThen(remember(run.id, fixed.thread), messages.finish(run.id, name)),
      );
      return fixed.value;
    });

    /** Ends a run whose checks still run after all its looks. */
    const stillRunning = (ci: Ci, round: number) =>
      stopWith(["CI didn't finish in time", ...(ci.waiting ?? [])].join(". "), `ci/${round}`);
    const always = p.pictures?.check?.name;
    // The last checks hold up no round before their label: whoever started them sooner.
    const early =
      p.last_checks === undefined ? undefined : { check: p.last_checks.check, due: false };
    /** Reads CI on the PR's head once. `known` to have passed already, it says so no second time. */
    const readCi = (name: string, round: number, known = false, logsSoFar = false) =>
      step(
        name,
        {
          returns: Ci,
          label: {
            title: "Checking CI",
            group: words.round(round),
            outcome: words.ciOutcome(p.base),
            bookkeeping: (read) => read.state === "pending" || (known && read.state === "passing"),
          },
        },
        github.ciOn(p.github, p.repo, number, {
          always,
          last: early,
          logsSoFar,
          conflicts: beside,
        }),
      );
    /**
     * Polls CI on the PR's head, in steps `<name>/<poll>` after the last one in `at`, until it's no
     * longer pending; to `begin` a round's reviews, only until GitHub says whether the PR conflicts.
     * `again`, for a head known to have passed, it says so no second time. With `head`, it waits for
     * that head alone: once another is pushed, it's the next round's.
     */
    const ciOf = Effect.fn(function* (
      name: string,
      round: number,
      at = { last: 0 },
      why?: "begin" | "again",
      head?: string,
    ) {
      const begin = why === "begin";
      for (let poll = 1; ; poll++) {
        const ci = yield* readCi(`${name}/${++at.last}`, round, why === "again");
        // A head that passed waits only for the quick looks: most of GitHub's answers come by then.
        const waits = begin
          ? ci.unsure === true && (ci.state === "pending" || poll <= SOON_LOOKS)
          : ci.state === "pending";
        // The quick looks come on top of the project's own.
        if (!waits || (head !== undefined && ci.head !== head)) return ci;
        if (poll >= p.ci.polls + (begin ? SOON_LOOKS : 0)) return ci;
        // GitHub works a conflict out within seconds of the first look.
        const soon = begin && poll <= SOON_LOOKS;
        yield* sleep(
          `${name}/${at.last}/wait`,
          soon ? Math.min(SOON, Duration.toMillis(span(p.ci.poll))) : span(p.ci.poll),
          { label: { title: words.ciWait(ci), group: words.round(round), ...kept } },
        );
      }
    });

    // The heads that the project's check that takes pictures has a page of.
    const checkPages = new Map<string, CheckPictures & { readonly url: string }>();
    const checkLinks = (head: string) => {
      const page = checkPages.get(head);
      return page === undefined
        ? []
        : [{ label: `All pictures of the ${p.pictures?.check?.name}`, url: page.url }];
    };
    /**
     * Brings into the run, once CI passed, the pictures of the project's check that aren't as the
     * base's. They take the place of an earlier head's, also when this head has none. A page
     * that can't be read is said, and holds nothing up.
     */
    const bringPictures = Effect.fn(function* (name: string, round: number, head: string) {
      const check = p.pictures?.check;
      if (check === undefined) return undefined;
      const read = yield* step(
        name,
        {
          returns: CheckPictures,
          label: {
            title: `Bringing the pictures of the ${check.name}`,
            group: words.round(round),
            outcome: words.checkPicturesOutcome(check.name, p.base),
            bookkeeping: (page) => page.url === null && page.unread !== true,
          },
        },
        checkPictures(p.github, p.repo, { name: check.name, head, base: p.base }).pipe(
          Effect.retry({ times: 2, schedule: Schedule.exponential("1 second") }),
          Effect.catch((error) =>
            Effect.succeed({
              url: null,
              why: `they couldn't be read, as ${error.message}`,
              unread: true as const,
              differ: 0,
              pictures: [],
            }),
          ),
          Effect.flatMap(({ pictures: taken, ...page }) =>
            Effect.map(
              keepPictures({ from: check.name, commit: head, pictures: taken }),
              (kept) => ({ ...page, kept }),
            ),
          ),
        ),
      );
      if (read.url === null) {
        // An earlier round may have read one of the same head, whose pictures are gone now.
        checkPages.delete(head);
        return undefined;
      }
      checkPages.set(head, { ...read, url: read.url });
      return read.kept === 0 ? undefined : { ...read, url: read.url, name: check.name, step: name };
    });

    // How often each head was asked about, as a question's name is used once in a run, and the
    // device its last Merge came from.
    const askedHeads = new Map<string, { asking: number; device?: string | undefined }>();
    /**
     * Asks the owner whether to merge `head`, once a head, and again only after an answer from a
     * device the warden takes none from: null once they say merge, what to change when they send it
     * back, and otherwise the run stops. `changed` when the ticket did since the reviews, before
     * anything was asked.
     */
    const askMerge = Effect.fn(function* (
      round: number,
      head: string,
      why: string,
      change: WorkflowMergeChange,
    ) {
      const asking = (askedHeads.get(head)?.asking ?? 0) + 1;
      const look = `ticket/${round}/merge${asking === 1 ? "" : `/${asking}`}`;
      if (yield* ticketChanged(look, round, { approved: false })) {
        return "changed" as const;
      }
      askedHeads.set(head, { asking });
      const answer = yield* cards.merge(
        {
          pr,
          base: p.base,
          head,
          asking,
          ticket: facts.displayKey,
          title: ticketText.title,
          why,
          change,
          note: words.mergeNote(change.points.length, ticketText.changes !== undefined),
          lastChecks: p.last_checks !== undefined,
          links: [...proving.mergeLinks(proofs, head), ...checkLinks(head)],
          timeout: span(p.timeouts.question),
        },
        {
          title: asking === 1 ? "Asks you whether to merge" : "Asks you again whether to merge",
          group: words.round(round),
        },
      );
      if (answer === "unaskable") {
        return yield* stopWith(
          `${pr} can't be named in a merge question the apps show as written`,
          `merge/${round}`,
        );
      }
      if (answer === "hold") return yield* stopWith("the owner held the merge", `merge/${round}`);
      if (answer === "unsigned") {
        return yield* stopWith(
          "the answer that sent it back came from no app the owner signed in to, so it doesn't count",
          `merge/${round}`,
        );
      }
      if ("sentBack" in answer) return answer;
      askedHeads.set(head, { asking, device: answer.device });
      return null;
    });
    /**
     * Whether the head's screens were seen, for a project that names its screens: why the owner
     * is asked before the gate, or null. `moved` when the PR's head is no longer `head`.
     */
    const screensSeen = Effect.fn(function* (round: number, head: string) {
      const screens = p.pictures;
      if (screens === undefined) return null;
      const page = checkPages.get(head);
      const checked = yield* step(
        `pictures/${round}`,
        {
          returns: PicturesCheck,
          label: {
            title: "Checking who saw the screens",
            group: words.round(round),
            outcome: words.picturesOutcome,
            bookkeeping: (read) => !read.moved && read.hold === null && read.points.length === 0,
          },
        },
        Effect.gen(function* () {
          const changed = yield* github.changedFiles(p.github, p.repo, number, head);
          const seen = yield* pictures;
          const saw = whoSaw(seen, `pictures/${round}/check`);
          return {
            moved: changed.moved,
            ...picturesHold({
              files: changed.changed,
              complete: !changed.cut,
              paths: screens.paths,
              phone: screens.phone ?? [],
              pictures: seen.pictures.filter(({ role }) => role !== screens.check?.name).length,
              viewed: saw.agents,
              reviewers: p.reviewers.map((reviewer) => reviewer.name),
              seeing: screens.seeing ?? [],
              round,
              who: (reviewer) => reviewerWord.get(reviewer) ?? reviewer,
              check: page &&
                screens.check && { ...page, name: screens.check.name, viewed: saw.check },
            }),
          };
        }),
      );
      return checked.moved ? ("moved" as const) : checked.hold;
    });
    // Heads whose checks the merge waited for once: a check that never reports goes to the owner.
    const waitedHeads = new Set<string>();
    /**
     * The PR read again before the owner is asked or the gate again: a closed or retargeted PR
     * stops the run, and `moved` when its head is no longer `head`.
     */
    const recheck = Effect.fn(function* (name: string, round: number, head: string) {
      const now = yield* step(
        name,
        {
          returns: Pull,
          label: {
            title: "Reading the pull request again",
            group: words.round(round),
            outcome: words.headOutcome(head),
            bookkeeping: (read) => read.head === head,
          },
        },
        github.readPull(p.github, p.repo, number),
      );
      if (now.state !== "open") return yield* stop(`${pr} was ${now.state} outside the loop`);
      if (now.head !== head) return "moved" as const;
      if (now.base !== p.base) {
        return yield* stopWith(`${pr} now merges into ${now.base}, not ${p.base}`, name);
      }
      return null;
    });
    // The heads the owner was asked about up to the last one they sent back, none of which is
    // reviewed, gated or merged again, and what they last asked to change.
    const returned = new Set<string>();
    let wanted = "";
    // What a round's last checks came to so far, which numbers their steps: they are looked at again
    // before each merge question and each gate. `passed` is the head they passed on.
    const lastAt = { round: 0, looks: 0, labels: 0, cards: 0, passed: "" };
    /**
     * Has the project's last checks run on `head`, which every reviewer approved and whose own tests
     * passed: puts their label on once nothing runs there and their check isn't there yet, and looks
     * for that check until it passed. Null once it did, else what the round does about the head.
     */
    const lastChecks = Effect.fn("lastChecks")(function* (
      round: number,
      head: string,
      asks: { readonly label: string; readonly check: string },
    ) {
      const group = words.round(round);
      const folds = FOLDS ? { section: words.LAST_CHECKS } : {};
      if (lastAt.round !== round) Object.assign(lastAt, { round, looks: 0, labels: 0, cards: 0 });
      const nth = (name: string, at: number) => `last/${round}/${name}${at === 1 ? "" : `/${at}`}`;
      const passedBefore = lastAt.passed === head;
      // Since the label went on, as costly checks can queue for hours.
      let looks = 0;
      let asked = false;
      let cancelled = false;
      for (;;) {
        const known: boolean = cancelled;
        const waits = (read: Ci) =>
          read.head === head &&
          (read.state === "pending" || (read.state === "passing" && read.last !== "passed"));
        const look = `last/${round}/${++lastAt.looks}`;
        const ci: Ci = yield* step(
          look,
          {
            returns: Ci,
            label: {
              title: "Looking at the last checks",
              group,
              ...folds,
              outcome: words.lastChecksOutcome(p.base),
              bookkeeping: (read) =>
                waits(read)
                  ? known || read.last !== "cancelled"
                  : passedBefore && read.head === head && read.state === "passing",
            },
          },
          github.ciOn(p.github, p.repo, number, {
            always,
            last: { check: asks.check, due: true },
            conflicts: true,
          }),
        );
        looks++;
        if (ci.state === "closed") return yield* stop(`${pr} was closed`);
        if (ci.head !== head) return "moved" as const;
        if (ci.state === "failing") return { failing: ci.failing, logs: ci.logs };
        if (ci.state === "conflict") {
          // The look read the PR before its checks: a push or retarget since isn't the builder's.
          return (yield* recheck(`recheck/${look}`, round, head)) ?? ("conflict" as const);
        }
        if (!waits(ci)) {
          lastAt.passed = head;
          return null;
        }
        cancelled = ci.last === "cancelled";
        // GitHub keeps one that was skipped on the head, so what a new label starts can't make up for it.
        const skipped = ci.state === "passing" && ci.last === "skipped";
        // While anything runs, that can be the checks' own run, whose last job has no check yet.
        if (!asked && !skipped && ci.state === "passing") {
          const name = nth("label", ++lastAt.labels);
          yield* step(
            name,
            {
              returns: Schema.Void,
              retry: { times: 3, schedule: Schedule.exponential("10 seconds") },
              label: {
                title: "Asking GitHub for the last checks",
                group,
                ...folds,
                outcome: () => "Asked GitHub for the last checks",
              },
            },
            Effect.gen(function* () {
              const now = yield* github.labelsOn(p.github, p.repo, number);
              // The next look says what became of it.
              if (now.state !== "open" || now.head !== head) return;
              const begun = store.entry(keys.lastChecksAsked(run.id), Schema.String);
              const on = now.labels.some((one) => one.toLowerCase() === asks.label.toLowerCase());
              if (on) {
                // This step's own, from a try that a restart cut off: its checks have been asked for.
                if (Option.getOrNull(yield* begun.get) === name) return;
                // Anyone else's, or an older version's: GitHub starts nothing for a label already on.
                yield* github.takeLabelOff(p.github, p.repo, number, asks.label);
              }
              yield* begun.set(name);
              yield* github.putLabelOn(p.github, p.repo, number, asks.label);
            }),
          );
          asked = true;
          looks = 0;
        }
        if (skipped || looks >= p.ci.polls) {
          const card = nth("card", ++lastAt.cards);
          const missing = words.lastChecksMissing(ci, asks);
          const again = yield* cards.lastChecks(
            card,
            { ticket: facts.displayKey, ...missing, timeout: span(p.timeouts.question) },
            { title: "Asks you whether to ask for the last checks again", group, ...folds },
          );
          if (!again) return yield* stopWith("the last checks didn't come through", card);
          asked = false;
          looks = 0;
          continue;
        }
        yield* sleep(`${look}/wait`, span(p.ci.poll), {
          label: { title: words.lastChecksWait(ci), group, ...folds, ...kept },
        });
      }
    });
    /**
     * What came of `head`'s tests since they passed: null where they still do. A check can run
     * again while a proof runs or a card is open, which takes hours or days. A project's last checks
     * are looked at with them, and have to stand as passed too.
     */
    const testsSince = Effect.fn(function* (round: number, head: string, looks: { last: number }) {
      if (p.last_checks !== undefined) return yield* lastChecks(round, head, p.last_checks);
      if (!beside) return null;
      const ci = yield* ciOf(`ci/${round}`, round, looks, "again", head);
      if (ci.state === "closed") return yield* stop(`${pr} was closed`);
      if (ci.head !== head) return "moved" as const;
      if (ci.state === "pending") return yield* stillRunning(ci, round);
      if (ci.state === "failing") return { failing: ci.failing, logs: ci.logs };
      if (ci.state === "passing") return null;
      // The poll read the PR before its checks: a push or retarget since isn't the builder's.
      return (yield* recheck(`recheck/${round}/ci`, round, head)) ?? ("conflict" as const);
    });
    /**
     * Gates `head` and merges it at exactly that head. Ends `merged`, `moved` (review the new
     * head), `changed` (review it again, against the ticket's new text), `conflict`, the checks
     * that failed on it after all or what the owner sent it back for (the builder fixes each), or
     * stops.
     */
    const gateAndLand = Effect.fn(function* (
      round: number,
      head: string,
      held: string | null,
      change: WorkflowMergeChange,
      looks: { last: number },
    ) {
      // The owner decides before the gate is asked, which a permit could let through: on screens no
      // one who can see looked at, and on what came of a version they sent back.
      const first = held ?? (returned.size > 0 ? "You sent an earlier version back." : null);
      if (first !== null && !askedHeads.has(head)) {
        if ((yield* recheck(`recheck/${round}/0`, round, head)) === "moved") {
          return "moved" as const;
        }
        const since = yield* testsSince(round, head, looks);
        if (since !== null) return since;
        const back = yield* askMerge(round, head, proving.mergeWhy(proofs, head, first), change);
        if (back !== null) return back;
      }
      for (let attempt = 1; ; attempt++) {
        // Also after each answer: a card can wait for days, and the ticket change under it.
        const approved = askedHeads.has(head);
        if (yield* ticketChanged(`ticket/${round}/gate/${attempt}`, round, { approved })) {
          return "changed" as const;
        }
        const since = yield* testsSince(round, head, looks);
        if (since !== null) return since;
        const askGate = warden.gate(p.warden, { run: run.id, pr, head });
        // What the gate just said, for the merge step's first try alone, which takes it as it
        // starts. A later one, after a failure or a resume, finds none and asks again.
        let fresh: Gate | undefined;
        const gated = yield* step(
          `gate/${round}/${attempt}`,
          {
            returns: Gate,
            retry: { times: 5, schedule: Schedule.exponential("10 seconds") },
            label: {
              title: "Checking whether it may merge",
              group: words.round(round),
              outcome: words.gateOutcome(askedHeads.has(head), p.reviewers.length),
            },
          },
          Effect.tap(askGate, (said) => Effect.sync(() => void (fresh = said))),
        );
        // The warden's own lines stay in the step's result, behind "Show details".
        let why = words.gateRefusal(gated);
        let refusedByGate = !gated.allow;
        let unlisted = gated.unlisted === true;
        if (gated.allow && gated.seq !== null) {
          const landed = yield* step(
            `land/${round}/${attempt}`,
            {
              returns: Landed,
              retry: { times: 3, schedule: Schedule.exponential("10 seconds") },
              label: {
                title: "Merging",
                group: words.round(round),
                outcome: words.landedOutcome(number, p.base),
              },
            },
            Effect.suspend(() => {
              const said = fresh;
              fresh = undefined;
              return github.land(
                p.github,
                {
                  repo: p.repo,
                  number,
                  head,
                  base: p.base,
                  run: run.id,
                  method: p.merge_method,
                  lastCheck: p.last_checks?.check,
                },
                said === undefined ? askGate : Effect.succeed(said),
                (name) => warden.holdsOn(p.warden, name),
                // The step can start again long after the look above, as after a pause.
                approval === undefined
                  ? undefined
                  : Effect.map(
                      ticketChange.approvedSince(name, issue, ticketText, approval),
                      (newer) => newer !== undefined,
                    ),
              );
            }),
          );
          // The next look finds it, and says what changed.
          if (landed.outcome === "ticket" || landed.outcome === "last") continue;
          if (landed.outcome === "merged") return "merged" as const;
          if (landed.outcome === "moved") return "moved" as const;
          if (landed.outcome === "conflict") return "conflict" as const;
          if (landed.outcome === "closed") return yield* stop(`${pr} was closed`);
          if (landed.outcome === "checks" && !waitedHeads.has(head)) {
            // Checks still run on the head, as leaving draft can start: wait for them, not the owner.
            waitedHeads.add(head);
            yield* sleep(`checks/${round}/${attempt}/wait`, span(p.ci.poll), {
              label: { title: "Waiting for checks before the merge", group: words.round(round) },
            });
            const ci = yield* ciOf(
              `checks/${round}/${attempt}`,
              round,
              undefined,
              undefined,
              beside ? head : undefined,
            );
            if (ci.state === "closed") return yield* stop(`${pr} was closed`);
            if (ci.head !== head) return "moved" as const;
            if (ci.state === "failing") return { failing: ci.failing, logs: ci.logs };
            if (ci.state === "conflict") {
              // The poll read the PR before its checks: a push or retarget since isn't the builder's.
              return (
                (yield* recheck(`recheck/${round}/${attempt}`, round, head)) ??
                ("conflict" as const)
              );
            }
            if (ci.state === "passing") continue;
            // Still running after the wait: the owner hears GitHub's reason.
            why = `${landed.why} CI on the head was still running after the wait.`;
          } else {
            why = landed.why;
            refusedByGate = "gate" in landed;
            unlisted = "unlisted" in landed;
          }
        }
        // A no from the gate or the merge: a PR changed since the round approved it is the
        // round's to take up, and no answer or gate again can pass it.
        if ((yield* recheck(`recheck/${round}/${attempt}`, round, head)) === "moved") {
          return "moved" as const;
        }
        const asked = askedHeads.get(head);
        if (refusedByGate && (asked === undefined || unlisted)) {
          // The owner's answer to the merge question for this head stands in for a permit. One from
          // a device the warden takes none from never will, so it's asked again under a new name.
          const reason = asked === undefined ? "" : words.unlistedDevice(asked.device);
          // A check can fail while the gate is asked, and no card is shown for a head that did.
          const since = yield* testsSince(round, head, looks);
          if (since !== null) return since;
          const back = yield* askMerge(round, head, proving.mergeWhy(proofs, head, reason), change);
          if (back !== null) return back;
          continue;
        }
        const again = yield* cards.refused(
          `refused/${round}/${attempt}`,
          { ticket: facts.displayKey, why, timeout: span(p.timeouts.question) },
          { title: "Asks you whether to try the merge again", group: words.round(round) },
        );
        if (!again) return yield* stopWith(`not merged: ${why}`, `refused/${round}/${attempt}`);
      }
    });

    /**
     * Whether the dispatcher's messages hold the merge of round `round`, which goes back to the
     * builder with them if so. As the round's merge begins, `begin`, none can come after the look.
     */
    const heldByMessages = Effect.fn(function* (
      name: string,
      round: number,
      head: string,
      begin: boolean,
    ) {
      if (facts.messages !== true) return false;
      const held = yield* step(
        name,
        {
          returns: Schema.Boolean,
          label: {
            title: "Looking for a message to fix first",
            group: words.round(round),
            outcome: (holds) =>
              holds ? "The dispatcher asked for a fix before the merge" : undefined,
            bookkeeping: (holds) => !holds,
          },
        },
        begin ? messages.beginMerge(run.id) : messages.holdsMerge(run.id),
      );
      if (!held) return false;
      // The owner reads this on a card: never the message, which is an agent's.
      last = "The project's dispatcher asked for a fix before the merge";
      const fixed = yield* sendBack(`fix/${round}`, { kind: "messages" }, round, head);
      pending = fixed.head === head ? undefined : "fix";
      return true;
    });

    let budget = p.rounds;
    let last = "";
    // Each round's findings the builder was sent and its answers, which later reviewers read.
    const earlier: Array<Earlier> = [];
    // What the round before left for this one to review, which the rounds' question says.
    let pending: "fix" | "moved" | undefined;
    // The round the run last asked to go on in.
    let asked: number | undefined;
    /**
     * Sends `head` back to the builder for what the owner wants changed, an instruction every
     * later agent gets too. The round that follows is over the settings' own.
     */
    const sendBackForOwner = Effect.fn("sendBackForOwner")(function* (
      round: number,
      head: string,
      said: cards.OwnWords | undefined,
    ) {
      if (said !== undefined) {
        instructions.push({ round, ...said });
        wanted = said.text;
      }
      // A Merge they gave an earlier head was for before this: a push back to it isn't what they want.
      for (const earlier of askedHeads.keys()) returned.add(earlier);
      budget++;
      last = `You sent it back: ${wanted}`;
      // The points so far were about the version before what the owner asked for.
      tally.length = 0;
      yield* sendBack(`fix/${round}`, { kind: "owner", reason: wanted }, round, head);
      pending = "fix";
    });
    /** The ticket changed since the round's reviews: one more, over the settings' own. */
    const reviewAgain = () => {
      budget++;
      pending = undefined;
    };
    /**
     * Ends the round on what CI came to, unless it passed, or still runs and the round `goesOn` with
     * its reviews: failed checks and a conflict go to the builder. True once it ended the round.
     */
    const endedByCi = Effect.fn("endedByCi")(function* (ci: Ci, round: number, goesOn = false) {
      if (ci.state === "closed") return yield* stop(`${pr} was closed`);
      if (ci.state === "pending" && !goesOn) {
        return yield* stillRunning(ci, round);
      }
      if (ci.state === "failing") {
        last = `CI failed: ${ci.failing.join("; ")}`;
        yield* sendBack(
          `fix/${round}`,
          { kind: "ci", failing: ci.failing, logs: ci.logs },
          round,
          ci.head,
        );
        pending = "fix";
        return true;
      }
      if (ci.state === "conflict") {
        // The poll read the PR before its checks: a push or retarget since isn't the builder's.
        if ((yield* recheck(`recheck/${round}/ci`, round, ci.head)) === "moved") {
          pending = "moved";
          return true;
        }
        last = `${pr} conflicts with ${p.base}`;
        yield* sendBack(`fix/${round}`, { kind: "conflict", base: p.base }, round, ci.head);
        pending = "fix";
        return true;
      }
      return false;
    });
    /** What the round does about a `head` that can't merge as it is after all. */
    const sendOn = Effect.fn("sendOn")(function* (
      came: "moved" | "conflict" | FailedChecks,
      round: number,
      head: string,
    ) {
      if (came === "moved") {
        pending = "moved";
        return;
      }
      last =
        came === "conflict"
          ? `${pr} conflicts with ${p.base}`
          : `CI failed: ${came.failing.join("; ")}`;
      yield* sendBack(
        `fix/${round}`,
        came === "conflict"
          ? { kind: "conflict", base: p.base }
          : { kind: "ci", failing: came.failing, logs: came.logs },
        round,
        head,
      );
      pending = "fix";
    });
    /**
     * Sends a round's `findings` to the builder, with the `checks` that failed by then. What it says
     * it can't settle from its box goes to the owner, whose answer every later agent gets.
     */
    const sendBackFindings = Effect.fn("sendBackFindings")(function* (
      round: number,
      head: string,
      findings: Earlier["findings"],
      checks?: FailedChecks,
      small: Earlier["small"] = [],
    ) {
      const fixed = yield* sendBack(
        `fix/${round}`,
        { kind: "review", findings, checks },
        round,
        head,
      );
      earlier.push({ round, findings, answers: fixed.answers, small });
      // A builder that pushed nothing leaves the head the round just reviewed.
      pending = fixed.head === head ? undefined : "fix";
      if (!beside) return;
      const answers = answersTo(findings, fixed.answers ?? []);
      const points = findings.flatMap((finding, index) => {
        const answer = answers[index];
        return answer?.answer === "blocked" ? [{ point: point(finding), why: answer.reason }] : [];
      });
      if (points.length === 0) return;
      const it = points.length === 1 ? "it" : "them";
      const said = yield* cards.stuck(
        `blocked/${round}`,
        {
          title: `The builder can't do ${words.count(points.length, "thing", "things")} a reviewer asked for in ${facts.displayKey}. Go on without ${it}?`,
          go: `Go on without ${it}`,
          goes: `No reviewer asks for ${it} again.`,
          body: words.blockedBody(points),
          timeout: span(p.timeouts.question),
        },
        { title: "The builder can't do what a reviewer asked for", group: words.round(round) },
      );
      if (said.kind === "stop") {
        return yield* stopWith(
          said.unanswered === true
            ? "no answer about what the builder can't do itself"
            : "the owner stopped it over what the builder can't do itself",
          `blocked/${round}`,
        );
      }
      if (said.instruction !== undefined) instructions.push({ round, ...said.instruction });
      // An instruction that doesn't count settles nothing: the owner said no word on the points.
      if (said.dropped !== true) {
        settled.push({ round, points, instructed: said.instruction !== undefined });
      }
    });
    /**
     * The tests while a round's reviews run, for a person to follow. Nothing is decided from it: the
     * round reads CI itself after each review. It looks until the tests end or the reviews do.
     */
    const watchTests = (name: string, round: number, head: string, over: Promise<void>) =>
      step.try(
        name,
        {
          returns: Schema.NullOr(Ci),
          label: {
            title: "The tests are running",
            group: words.round(round),
            together: words.reviewsTogether(
              p.review_order === "turns" ? 1 : p.reviewers.length,
              true,
            ),
            outcome: words.testsOutcome,
            bookkeeping: { onceDone: (read) => words.testsOutcome(read) === undefined },
          },
        },
        Effect.raceFirst(
          Effect.as(
            Effect.promise(() => over),
            null,
          ),
          Effect.gen(function* () {
            for (;;) {
              yield* Effect.sleep(span(p.ci.poll));
              const read = yield* Effect.option(
                github.ciOn(p.github, p.repo, number, {
                  always,
                  last: early,
                  conflicts: true,
                }),
              );
              if (Option.isNone(read)) continue;
              if (read.value.head !== head) return null;
              if (read.value.state !== "pending") return read.value;
            }
          }),
        ),
      );
    for (let round = 1; ; round++) {
      if (round > budget) {
        asked = round;
        const said = yield* cards.stuck(
          `stuck/${round}`,
          {
            title: `${facts.displayKey} hasn't passed review in ${p.rounds} rounds. Go on?`,
            go: "More rounds",
            goes: `Give it ${p.rounds} more rounds.`,
            body: words.stuckBody(pending, last),
            timeout: span(p.timeouts.question),
          },
          { title: words.stuckTitle(pending) },
        );
        if (said.kind === "stop") {
          return yield* stopWith(`no approval in ${budget} rounds`, `stuck/${round}`);
        }
        if (said.instruction !== undefined) {
          instructions.push({ round: round - 1, ...said.instruction });
        }
        budget += p.rounds;
      }
      const looks = { last: 0 };
      let ci = yield* ciOf(`ci/${round}`, round, looks, beside ? "begin" : undefined);
      // Only GitHub's word that it doesn't conflict lets a review start while the tests run.
      if (yield* endedByCi(ci, round, beside && ci.unsure !== true)) continue;
      const head = ci.head;
      // What this round's reviewers check, and so all its merge card may show: a later read of CI has
      // the description as it is by then, which nobody was given.
      const { summary } = ci;
      if (returned.has(head)) {
        // The builder pushed nothing for it, and the head's own merge question is answered.
        const said = yield* cards.stuck(
          `unchanged/${round}`,
          {
            title: `Nothing new came for ${facts.displayKey} since you sent it back. Go on?`,
            go: "Try again",
            goes: "Ask the builder again for what you sent it back for.",
            body: `You sent it back for:\n\n${written(wanted)}`,
            timeout: span(p.timeouts.question),
          },
          { title: "Nothing new since you sent it back", group: words.round(round) },
        );
        if (said.kind === "stop") {
          return yield* stopWith(
            said.unanswered === true
              ? "no answer after the builder pushed nothing for a version the owner sent back"
              : "the owner stopped it after sending it back",
            `unchanged/${round}`,
          );
        }
        yield* sendBackForOwner(round, head, said.instruction);
        continue;
      }
      // Once for all of the round's reviewers, so they judge by one text.
      yield* ticketChanged(`ticket/${round}`, round);
      let brought = false;
      let checked: Review["checked"];
      // Whether a reviewer that looks at pictures had them in its brief.
      let shown = false;
      const seesPictures = ({ name }: Project["reviewers"][number]) =>
        p.pictures?.seeing?.includes(name) === true;
      const bring = Effect.fn(function* () {
        if (brought || ci.state !== "passing") return undefined;
        brought = true;
        return yield* bringPictures(`pictures/${round}/check`, round, head);
      });
      const turns = p.review_order === "turns";
      const isLate = beside && p.late_round !== undefined && round >= p.late_round;
      const reviewing = Effect.fn("reviewing")(function* (
        reviewer: Project["reviewers"][number],
        index: number,
        /** A look at the check's pictures alone, which came after the reviews. */
        look = false,
      ) {
        const name = `${look ? `pictures/${round}/check` : `review/${round}`}/${reviewer.name}`;
        const running = ci.state === "pending";
        const who = reviewerWord.get(reviewer.name) ?? reviewer.name;
        const reviewed = yield* agent(name, {
          role: "reviewer",
          project: p.project,
          ...(p.environment === undefined ? {} : { environment: p.environment }),
          model: reviewer.model,
          workspace: { type: "worktree", baseRef: branch, startFromOrigin: true },
          brief: reviewerBrief(
            p.templates,
            ticketText,
            {
              ...at,
              branch,
              pr: number,
              head,
              round,
              screens: p.pictures?.paths,
              seesImages: seesPictures(reviewer),
              checked,
              awaits: running ? always : undefined,
              only: look ? "pictures" : undefined,
              summary,
              spec,
              running: running ? { failing: ci.failing } : undefined,
              late: beside ? p.late_round : undefined,
              settled,
            },
            earlier,
            instructions,
          ),
          returns: isLate ? LateVerdict : Verdict,
          timeout: span(p.timeouts.review),
          label: {
            title: look ? `${who} is looking at the ${always}'s pictures` : `${who} is reviewing`,
            task: words.reviewTask(number, head, round),
            ...(look
              ? {}
              : turns
                ? {
                    waiting: words.reviewsWaiting(
                      p.reviewers,
                      index,
                      (name) => reviewerWord.get(name) ?? name,
                    ),
                    ...(running ? { together: words.reviewsTogether(1, true) } : {}),
                  }
                : { together: words.reviewsTogether(p.reviewers.length, running) }),
            group: words.round(round),
            outcome: words.verdictOutcome(who, head),
          },
        });
        // Kept as each review returns, so a sibling that fails can't lose it. Not under
        // `review/`: the warden reads every step there as a review.
        yield* step(
          `kept/${name}`,
          { returns: Schema.Void, label: saved },
          remember(run.id, reviewed.thread),
        );
        return { reviewer: reviewer.name, verdict: reviewed.value };
      });
      const verdicts: Array<{ reviewer: string; verdict: Verdict }> = [];
      let next: AfterReviews | undefined;
      let sooner = false;
      let stands = roundStands(head, ci, verdicts, p.reviewers.length);
      // Ends at what the round came to. Every turn of it does what the last stored read says, so a
      // replay takes the same steps whichever of the tests and the reviews ended first.
      for (;;) {
        if (stands === "review") {
          const from = verdicts.length;
          const asked = p.reviewers.slice(from, turns ? from + 1 : undefined);
          checked ??= yield* bring();
          shown ||= checked !== undefined && asked.some(seesPictures);
          const running = ci.state === "pending";
          const over = Promise.withResolvers<void>();
          // The tests first: the apps show the step that started last as the one at work.
          const [tests, reviews] = yield* Effect.all(
            [
              running
                ? watchTests(`ci/${round}/beside/${from + 1}`, round, head, over.promise)
                : Effect.undefined,
              Effect.tap(
                Effect.forEach(asked, (reviewer, at) => reviewing(reviewer, from + at), {
                  concurrency: "unbounded",
                }),
                () => Effect.sync(over.resolve),
              ),
            ],
            { concurrency: "unbounded" },
          );
          verdicts.push(...reviews);
          if (beside) {
            const found = reviews.some(({ verdict }) => !approves(head, verdict));
            const known =
              !running || (tests?.outcome === "done" && tests.value?.state === "passing");
            ci = yield* readCi(`ci/${round}/${++looks.last}`, round, known, found);
          }
        } else if (stands === "wait") {
          ci = yield* ciOf(`ci/${round}`, round, looks, undefined, head);
          // Still running after all its looks, which ends the run below.
          if (ci.state === "pending" && ci.head === head) break;
        } else break;
        stands = roundStands(head, ci, verdicts, p.reviewers.length);
        // Once no more reviews can come: also before a wait for the tests, which can take hours.
        const asksNoMore =
          stands !== "review" && (stands !== "wait" || verdicts.length === p.reviewers.length);
        if (next !== undefined || !asksNoMore) continue;
        const now = yield* step(
          `head/${round}`,
          {
            returns: Reviewed,
            label: {
              title: "Reading the pull request again",
              group: words.round(round),
              outcome: words.headOutcome(head),
              bookkeeping: (read) => read.head === head,
            },
          },
          Effect.map(github.readPull(p.github, p.repo, number), (pull) => ({
            ...pull,
            sooner: true as const,
            tells: true as const,
          })),
        );
        sooner = now.sooner === true;
        next = afterReviews(head, now, verdicts);
        if (next.kind === "closed") return yield* stop(`${pr} was closed`);
        if (next.kind === "moved") {
          stands = "moved";
          break;
        }
        // Not for a round read before this was told, which a run begun then replays.
        if (now.tells === true) {
          yield* step(
            `told/${round}`,
            {
              returns: Schema.Void,
              label: {
                title: "Telling the project's dispatcher what the reviews found",
                group: words.round(round),
                ...kept,
              },
            },
            reviewsIn({
              loop,
              name,
              projectId: issue.projectId,
              run: { id: run.id, title: `${issue.displayKey} ${issue.title}` },
              round,
              head,
              verdicts: verdicts.map(({ reviewer, verdict }) => ({
                who: reviewerWord.get(reviewer) ?? reviewer,
                verdict,
              })),
              unasked: p.reviewers
                .slice(verdicts.length)
                .map((reviewer) => reviewerWord.get(reviewer.name) ?? reviewer.name),
            }),
          );
        }
      }
      if (stands === "moved") {
        pending = "moved";
        continue;
      }
      // The pictures of a walk that ended after the reviews began: one reviewer looks at those alone.
      if (stands === "passed") {
        checked ??= yield* bring();
        const at = p.reviewers.findIndex(seesPictures);
        if (checked !== undefined && !shown && at >= 0) {
          const looked = yield* reviewing(p.reviewers[at]!, at, true);
          verdicts.push(looked);
          if (!approves(head, looked.verdict)) {
            // What it found is of a head that another push has replaced.
            if ((yield* recheck(`recheck/${round}/look`, round, head)) === "moved") {
              pending = "moved";
              continue;
            }
            next = afterReviews(head, { state: "open", head }, [looked]);
          }
        }
      }
      // What a late round names beside what it asks for: the next reviewers get it, not the builder.
      const beyond = verdicts.flatMap(({ reviewer, verdict }) =>
        isLate && verdict.head === head
          ? named(verdict).small.map((one) => ({ ...one, reviewer }))
          : [],
      );
      if (next?.kind === "changes") {
        // Only rounds that asked for changes count: an approval the run went on past isn't one.
        tally.push({ round, points: next.findings.length });
        const checks = failedOn(head, ci);
        last = [
          ...next.findings.map(
            (finding) =>
              `${reviewerWord.get(finding.reviewer) ?? finding.reviewer}: ${finding.summary}`,
          ),
          ...(checks === undefined ? [] : [`CI failed: ${checks.failing.join("; ")}`]),
        ].join("\n");
        if (sooner && asksSooner(round, tally, asked)) {
          asked = round;
          const said = yield* cards.stuck(
            `unsettled/${round}`,
            {
              title: `${facts.displayKey}'s reviews aren't settling after ${round} rounds. Go on?`,
              go: "Go on",
              goes: "Send these points to the builder and review again.",
              body: words.unsettledBody(tally, last),
              timeout: span(p.timeouts.question),
            },
            { title: "Reviews aren't settling", group: words.round(round) },
          );
          if (said.kind === "stop") {
            return yield* stopWith(
              said.unanswered === true
                ? `no answer after ${round} rounds whose points didn't fall`
                : `the owner stopped it after ${round} rounds`,
              `unsettled/${round}`,
            );
          }
          if (said.instruction !== undefined) {
            instructions.push({ round, ...said.instruction });
          }
        }
        yield* sendBackFindings(round, head, next.findings, checks, beyond);
        continue;
      }
      if (stands !== "passed") {
        yield* endedByCi(ci, round);
        continue;
      }
      // Points an approval named don't hold the merge: they go to the PR's Known limits.
      const small = verdicts.flatMap(({ reviewer, verdict }) =>
        named(verdict).small.map(
          (finding) => `${reviewerWord.get(reviewer) ?? reviewer}: ${point(finding)}`,
        ),
      );
      if (small.length > 0) {
        yield* step.try(
          `limits/${round}`,
          {
            returns: Schema.Void,
            retry: { times: 3, schedule: Schedule.exponential("10 seconds") },
            label: {
              title: "Adding the small points to the PR's Known limits",
              group: words.round(round),
              outcome: (added) =>
                added.outcome === "failed"
                  ? `Couldn't add the small points to the PR: ${added.reason}`
                  : "Added the small points to the PR's Known limits",
            },
          },
          github.setKnownLimits(p.github, p.repo, number, words.knownLimits(head, small), {
            start: keys.commentMarker(run.id, "limits"),
            end: keys.commentMarker(run.id, "limits/end"),
          }),
        );
      }
      if (proofs !== undefined && proving.provesHead(proofs)) {
        // Before a proof is asked for, which uses credits on a head that is about to change.
        if (yield* heldByMessages(`messages/${round}`, round, head, false)) continue;
        if (yield* ticketChanged(`ticket/${round}/proof`, round, { approved: false })) {
          reviewAgain();
          continue;
        }
        const proven = yield* proving.afterApproval(proofs, round, head, words.round(round), {
          number,
          pr,
        });
        if (proven.kind === "moved") {
          pending = "moved";
          continue;
        }
        if (proven.kind === "refuted") {
          last = proven.findings
            .map((finding) => `${finding.reviewer}: ${finding.summary}`)
            .join("\n");
          // Tests that failed while it ran go to the builder with what it refuted.
          if (beside) ci = yield* readCi(`ci/${round}/${++looks.last}`, round, true, true);
          yield* sendBackFindings(round, head, proven.findings, failedOn(head, ci), beyond);
          continue;
        }
      }
      if (p.last_checks !== undefined) {
        // Before the costly checks, which a head about to change has no use for.
        if (yield* heldByMessages(`messages/${round}/last`, round, head, false)) continue;
        if (yield* ticketChanged(`ticket/${round}/last`, round, { approved: false })) {
          reviewAgain();
          continue;
        }
        const came = yield* lastChecks(round, head, p.last_checks);
        if (came !== null) {
          yield* sendOn(came, round, head);
          continue;
        }
      }
      const held = yield* screensSeen(round, head);
      if (held === "moved") {
        pending = "moved";
        continue;
      }
      if (yield* heldByMessages(`messages/${round}/merge`, round, head, true)) continue;
      const change = { summary: summary ?? null, points: cardPoints(small) };
      const landed = yield* gateAndLand(round, head, held, change, looks);
      if (landed !== "merged" && facts.messages === true) {
        yield* step(
          `messages/${round}/reopen`,
          { returns: Schema.Void, label: kept },
          messages.leaveMerge(run.id),
        );
      }
      if (landed === "merged") break;
      if (landed === "changed") {
        reviewAgain();
        continue;
      }
      if (typeof landed === "object" && "sentBack" in landed) {
        yield* sendBackForOwner(round, head, landed.sentBack);
        continue;
      }
      yield* sendOn(landed, round, head);
    }

    // Moved once: a step run again after a crash finds the ticket already there.
    yield* step(
      "done",
      {
        returns: Schema.Void,
        label: {
          title: `Moving the ticket to ${p.done}`,
          outcome: () => `Moved the ticket to ${p.done}`,
        },
      },
      Effect.flatMap(issues.read(issue), (detail) =>
        detail.state.name === p.done ? Effect.void : issues.setState(issue, p.done),
      ),
    );
    return { pr, base: p.base, merged: true };
  }),
);

/** Starts the ticket run for an issue a project's trigger saw opened. */
workflow(
  "loop-intake",
  {
    version: 1,
    title: "New ticket",
    description: "Starts a loop-ticket run for each new ticket opened with the loop's labels.",
    outcome: () => "Started the ticket's run",
    payload: Issue,
    listed: "background",
    // One trigger for each project and labels, however many entries share them.
    triggers: [
      ...new Map(
        entries.map(([, entry]) => {
          const labels = [...new Set(entry.labels)].toSorted();
          return [JSON.stringify([entry.project, labels]), { project: entry.project, labels }];
        }),
      ).values(),
    ].map((watched) => issues.opened(watched)),
  },
  Effect.fn(function* (issue) {
    const started = yield* step(
      "start",
      {
        returns: Schema.NullOr(Schema.String),
        label: {
          title: "Starting the ticket's run",
          outcome: (runId) =>
            runId === null
              ? undefined
              : runId === "dispatcher"
                ? "Left it to the project's dispatcher"
                : "Started the ticket's run",
        },
      },
      Effect.gen(function* () {
        const name = entryFor(projectsOn(loop), issue);
        if (name === undefined) return null;
        // With its dispatcher on, only the dispatcher starts the project's runs.
        if (!loopStarts(loop, name)) return "dispatcher";
        const { runId } = yield* start(
          ticket,
          { project: name, issue },
          { key: keys.ticketRun(name, issue), subject: issue },
        );
        return runId;
      }),
    );
    if (started === null) return yield* skip(`${issue.displayKey} is no project's loop ticket`);
    if (started === "dispatcher") {
      return yield* skip(`${issue.displayKey}'s project has a dispatcher, which picks its tickets`);
    }
    yield* title(`Picked up ${issue.displayKey}`);
    return started;
  }),
);

const sweep = String(loop.now().shared["sweep"] ?? "15 minutes");

const Swept = Schema.Struct({
  started: Schema.Number,
  refused: Schema.Array(Schema.String),
  /** The tickets whose run this sweep began; absent from a sweep made before it said. */
  began: Schema.optional(Schema.Array(Schema.String)),
});
type Swept = typeof Swept.Type;

const tickets = (keys: ReadonlyArray<string>) =>
  keys.length <= 3 ? keys.join(", ") : `${keys.slice(0, 2).join(", ")} and ${keys.length - 2} more`;

/** What a sweep came to: the runs it began, and the tickets the engine wouldn't start. */
const sweptText = (swept: Swept) => {
  const began = swept.began ?? [];
  const opened =
    began.length === 0
      ? swept.began === undefined
        ? `Saw to the runs of ${words.count(swept.started, "open ticket", "open tickets")}`
        : "Started no run"
      : `Started ${began.length === 1 ? `${began[0]}'s run` : `runs for ${tickets(began)}`}`;
  return swept.refused.length === 0
    ? opened
    : `${opened}, and ${swept.refused.length} wouldn't start`;
};

/** Starts the ticket run for every open loop ticket, so one intake missed still runs. */
workflow(
  "loop-sweep",
  {
    version: 1,
    title: "Look for new tickets",
    description: `Every ${sweep}, starts a loop-ticket run for any open loop ticket that has none.`,
    outcome: sweptText,
    payload: Tick,
    listed: "background",
    triggers: [every(span(sweep))],
  },
  Effect.fn(function* (tick) {
    const swept = yield* step(
      "start",
      {
        returns: Swept,
        label: {
          title: "Looking for open tickets with no run",
          outcome: (swept) => ({ text: sweptText(swept), points: swept.refused }),
        },
      },
      Effect.gen(function* () {
        // The dispatchers' watcher has no timer once none is on, so the questions they left open
        // are taken back here. Ignored if it fails: the tickets still start.
        yield* Effect.ignore(takeBackUnowned(loop));
        let started = 0;
        const began: Array<string> = [];
        const refused: Array<string> = [];
        // Tickets whose run was already there, by the run's key.
        const found = new Map<string, string>();
        const projects = projectsOn(loop);
        for (const [name, entry] of Object.entries(projects)) {
          if (!loopStarts(loop, name)) continue;
          const open = yield* issues.list({
            project: entry.project,
            labels: entry.labels,
            state: "open",
            limit: 100,
          });
          for (const issue of open) {
            if (entryFor(projects, issue) !== name) continue;
            // One ticket the engine won't start, such as one whose ended run was pruned, leaves
            // the rest of the sweep to go on.
            const result = yield* Effect.result(
              start(
                ticket,
                { project: name, issue },
                { key: keys.ticketRun(name, issue), subject: issue },
              ),
            );
            if (result._tag === "Success") {
              started++;
              if (result.success.created) began.push(issue.displayKey);
              else found.set(keys.ticketRun(name, issue), issue.displayKey);
            } else refused.push(`${issue.displayKey}: ${String(result.failure)}`);
          }
        }
        // A step tried again finds the runs its first try began already there: a run that
        // started once this sweep was due counts as begun, so the sweep that began it stays listed.
        if (found.size > 0) {
          // Newest first, a page at a time, back to when this sweep was due.
          const since = new Set<string>();
          let before: string | undefined;
          for (;;) {
            const page = yield* runs({ workflow: ticket, before, limit: 500 });
            for (const one of page) if (one.startedAt >= tick.scheduledAt) since.add(one.key);
            const last = page.at(-1);
            if (page.length < 500 || last === undefined || last.startedAt < tick.scheduledAt) break;
            before = last.id;
          }
          for (const [key, displayKey] of found) if (since.has(key)) began.push(displayKey);
        }
        return { started, refused, began };
      }),
    );
    // Nothing begun and nothing refused is a sweep with nothing to do, which lists leave out.
    if (swept.began !== undefined && swept.began.length === 0 && swept.refused.length === 0) {
      return yield* skip("No open ticket needed a run");
    }
    yield* title("Checked for open tickets");
    return swept;
  }),
);

// The Archimedes experiment reads the loop's projects, so it is registered where they're declared.
experimentWorkflow(loop);
// A project's paid experiments, also with none set up: one still going is always stopped.
paidExperiments();

// A project's dispatcher reads its ticket runs, so it is registered where they are, beside what
// it proposes and starts.
dispatcherWorkflow(loop, WORKFLOW);
dispatcherActions(loop, ticket);
// Reads Aristotle's nightly checks of the projects that have them, for their dispatchers.
nightWorkflows(loop);

// Sets a project up for all of the above, on one Yes.
projectProposal(loop);
projectSetupWorkflow(loop);
packageSearch();
workspaceRebuild();

// One command as root, on one Yes.
rootCommandWorkflow();

// One use of a stored login, on the owner's Yes.
loginWorkflow();
