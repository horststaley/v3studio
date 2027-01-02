// What a project's dispatcher does beyond reading: it proposes a ticket, which the owner says yes
// or no to on a card, starts the run of a ticket the owner said yes to, within the owner's number,
// and sets itself a wake-up. The server's `t3_dispatch` starts these runs for the dispatcher's
// thread, naming its V3 Studio project, which is how each finds the project entry it acts for.
import { inline, spelled, written } from "./briefs.ts";
import { branchesOf } from "./decide.ts";
import { inPlace, Replaces, unanswered } from "./dispatcherCards.ts";
import { dispatcherClose } from "./dispatcherClose.ts";
import { dispatcherExperiments } from "./dispatcherExperiments.ts";
import { dispatcherFaults } from "./dispatcherFaults.ts";
import { dispatcherProofs } from "./dispatcherProofs.ts";
import { dispatcherQuestions } from "./dispatcherQuestions.ts";
import * as github from "./github.ts";
import * as keys from "./keys.ts";
import { dispatchersOf, type Loop, readProject } from "./projects.ts";
import { sameText } from "./sameText.ts";
import { afterAnswer } from "./sites.ts";
import { ENDINGS, GOING, going, type Listed, ofAnotherProject } from "./wakes.ts";
import * as warden from "./warden.ts";

const { workflow, step, ask, sleep, stop, start, store, issues, within } = T3;
type Issue = typeof T3.Issue.Type;
/** The ticket workflow, which a start runs. */
type TicketWorkflow = Parameters<
  typeof start<{
    readonly project: string;
    readonly issue: Issue;
    readonly attempt?: number | undefined;
  }>
>[0];

const kept = { bookkeeping: true } as const;
/** A ticket as a run's payload names it, from what reading it gave. */
const asIssue = Schema.decodeEffect(T3.Issue);
/** The workflow of a dispatcher's proposals, whose ends the watcher tells it of. */
export const PROPOSALS = "loop-dispatcher-propose";
/** The workflow of its requests for internet sites, told of the same way. */
export const SITES = "loop-dispatcher-site";
/** The workflow of the wake-ups it sets itself, told of the same way. */
export const WAKES = "loop-dispatcher-wake";
/** How many runs one read of a list gives. */
const RUNS_PAGE = 500;
/** How long a proposal's card waits for the owner. */
const PROPOSAL_WAITS = "7 days";
/** The choices of a site's card, and what each does to the project's settings. */
const SITE_ANSWERS = {
  "Allow this site": "site",
  "Allow all sites from now on": "all",
  No: "no",
} as const;
/** The kind of question a proposal asks, as a workflow's `asks` lists it. */
export const PROPOSAL_ASKS = { proposal: "Approve a ticket" } as const;

/** The owner's Yes to a ticket's exact text, from an app they signed in to. */
export const Approval = Schema.Struct({
  /** The ticket's web address: a Yes is for this ticket, not another with its key. */
  url: Schema.String,
  title: Schema.String,
  body: Schema.String,
  sessionId: Schema.String,
  /** When it was kept, which can be long after the answer: a proposal may pause in between. */
  at: Schema.String,
  /** When the owner answered; absent from a Yes kept before this was, which starts no second run. */
  answered: Schema.optional(Schema.String),
  /** The key of the run it started: one Yes covers one start. */
  used: Schema.optional(Schema.String),
});

/** The project entry whose dispatcher acts, with what its actions need. */
const Acting = Schema.NullOr(
  Schema.Struct({
    name: Schema.String,
    project: Schema.String,
    labels: Schema.Array(Schema.String),
    runs: Schema.Number,
  }),
);

/** The ticket as the tracker holds it now, as an approval is compared with it. */
interface Reads {
  readonly url: string;
  readonly title: string;
  readonly body: string;
}

/** Whether two texts of a ticket read the same, but for how its tracker keeps Markdown. */
export const reads = (one: Omit<Reads, "url">, other: Omit<Reads, "url">) =>
  one.title === other.title && sameText(one.body, other.body);

/**
 * Whether `now` is the ticket the owner approved, reading as it did. A Yes covers the ticket and
 * text the owner saw, never what the ticket became after.
 */
export const matches = (approval: typeof Approval.Type, now: Reads) =>
  approval.url === now.url && reads(approval, now);

export const approvalOf = (name: string, issue: { readonly scope: string; readonly key: string }) =>
  store.entry(keys.dispatcherApproval(name, issue), Approval);

/** The ticket a run is about, as the tracker the run uses names it. */
const ticketOf = (run: Listed) =>
  run.subject?.address as { readonly tracker?: unknown } | null | undefined;

/** Whether run `runId` takes the owner's changes to its ticket: one from before it could has none. */
export const followsTicket = (runId: string) =>
  store.entry(keys.followsTicket(runId), Schema.Literal(true));

/**
 * Whether a Yes covers the start of the run `key`, the ticket's last run being `last`: given after
 * that one ended, and not used by another start.
 */
export const covers = (
  approval: typeof Approval.Type,
  last: Pick<Listed, "endedAt"> | undefined,
  key: string,
) =>
  (approval.used === undefined || approval.used === key) &&
  (last === undefined ||
    (last.endedAt !== null &&
      approval.answered !== undefined &&
      Date.parse(approval.answered) > Date.parse(last.endedAt)));

/**
 * Whether the owner approved the ticket both as the run read it, `read`, which its agents work
 * from, and as it reads now. Read afresh only when `read` is what the owner approved.
 */
export const approvedNow = (name: string, issue: Issue, read: Reads) =>
  Effect.flatMap(approvalOf(name, issue).get, (approval) =>
    Option.isNone(approval) || !matches(approval.value, read)
      ? Effect.succeed(false)
      : // A ticket that can't be read now isn't known to read as approved: a permit, or the
        // owner, decides instead.
        issues.read(issue).pipe(
          Effect.map((now) => matches(approval.value, now)),
          Effect.orElseSucceed(() => false),
        ),
  );

const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** What the card says of a ticket's last run: a line above its text, and what a Yes then does. */
const ranBefore = (
  displayKey: string,
  last: Pick<Listed, "status" | "detail">,
  follows: boolean,
) => {
  if (going(last)) {
    return {
      line: `${displayKey}'s run is still going: a Yes given before it ends doesn't start it again.`,
      yes: follows
        ? "Change it as written; the run going now gets it before its next review, fix or merge."
        : "Change it as written; the run going now keeps the text it began with.",
    };
  }
  if (last.status === "completed") {
    return {
      line: `${displayKey} ran before, and that run merged its pull request, so it doesn't run again.`,
      yes: "Change it as written; no run starts.",
    };
  }
  const said = last.detail?.trim() ? `: ${inline(cut(spelled(last.detail), 300))}` : ".";
  return {
    line: `${displayKey} ran before, and that run ${ENDINGS[last.status] ?? "ended"}${said}`,
    yes: "Change it as written; the dispatcher may then start it again, in a new pull request. An earlier one stays as it is.",
  };
};

/** Which of the project's labels a ticket lacks. */
const lacked = (
  ticket: { readonly labels: ReadonlyArray<{ readonly name: string }> },
  labels: ReadonlyArray<string>,
) => labels.filter((label) => !ticket.labels.some(({ name }) => name === label));

/** The ticket's text as the card shows it: its title, then its body, as they are filed. */
const shown = (text: { readonly title: string; readonly body: string }) =>
  written(text.body.trim() === "" ? text.title : `${text.title}\n\n${text.body}`);

/**
 * Whether a ticket is the project's own: resolved to it, writable, and in one of its own tracker
 * bindings, not merely a team or repository its account can reach.
 */
const ownTicket = (
  who: { readonly project: string },
  ticket: { readonly project: string; readonly url: string },
  detail: { readonly projectId: string; readonly writable: boolean },
) =>
  detail.projectId !== who.project || !detail.writable
    ? Effect.succeed(false)
    : issues.bound(ticket);

export const dispatcherActions = (loop: Loop, ticket: TicketWorkflow) => {
  const ticketWorkflow = ticket.name;
  /**
   * Finds the entry whose dispatcher is on for V3 Studio project `projectId` and has a run going;
   * null if none. A project has one at most (`dispatchersOf`).
   */
  const actingNow = Effect.fn("actingNow")(function* (projectId: string) {
    for (const [name, entry] of Object.entries(dispatchersOf(loop))) {
      if (!entry.on || entry.project !== projectId) continue;
      const runs = yield* T3.runs({
        workflow: "loop-dispatcher",
        keyPrefix: keys.dispatcherRuns(name),
        limit: 5,
      });
      if (!runs.some(going)) return null;
      return { name, project: entry.project, labels: entry.labels, runs: entry.runs };
    }
    return null;
  });
  /** `actingNow` as a step, to stop at once a run no dispatcher asked for. */
  const acting = (asked: { readonly projectId: string }) =>
    step(
      "who",
      { returns: Acting, label: { title: "Finding the dispatcher's project", ...kept } },
      actingNow(asked.projectId),
    );
  /** Said when the dispatcher was turned off, or its entry moved, since the run began. */
  const OFF = "your project's dispatcher is off now, or its entry is in another project";

  /**
   * The project entry's ticket runs going now, read a page at a time, of its V3 project only.
   * Every going status in one read, paged by when each run started, which never changes: a run
   * resumed, failed or asking while the pages are read is still on its page.
   */
  const goingRuns = Effect.fn("goingRuns")(function* (name: string, project: string) {
    const found = new Map<string, { readonly key: string }>();
    let before: string | undefined;
    for (;;) {
      const page = yield* T3.runs({
        workflow: ticketWorkflow,
        keyPrefix: keys.ticketRuns(name),
        status: GOING,
        limit: RUNS_PAGE,
        ...(before === undefined ? {} : { before }),
      });
      for (const one of page) if (!ofAnotherProject(one, project)) found.set(one.id, one);
      before = page[page.length - 1]?.id;
      if (page.length < RUNS_PAGE || before === undefined) return [...found.values()];
    }
  });

  /** Every run of a ticket, the last one first. */
  const triesOf = (name: string, issue: { readonly scope: string; readonly key: string }) =>
    Effect.map(
      T3.runs({ workflow: ticketWorkflow, keyPrefix: keys.ticketRun(name, issue) }),
      (found) =>
        found
          .map((one) => ({ ...one, ...keys.ticketTry(one.key) }))
          .filter((one) => one.ticket === keys.ticketRun(name, issue))
          .toSorted((a, b) => b.attempt - a.attempt),
    );

  /**
   * Why `detail` can't be changed or started for `who`, if it can't: not the project's own, or
   * closed. Read in the step that acts, so a card that waited days acts on the ticket as it is.
   */
  const unfit = (
    who: { readonly project: string },
    url: string,
    detail: Parameters<typeof ownTicket>[2] & {
      readonly displayKey: string;
      readonly state: { readonly category: string };
    },
  ) =>
    Effect.map(ownTicket(who, { project: who.project, url }, detail), (own) =>
      !own
        ? `${detail.displayKey} isn't one of your project's tickets`
        : detail.state.category === "closed"
          ? `${detail.displayKey} is closed`
          : undefined,
    );

  dispatcherQuestions(loop, acting, ownTicket);
  dispatcherProofs(acting);
  dispatcherFaults({ acting, ownTicket, off: OFF });
  dispatcherExperiments(loop, acting, actingNow, OFF);
  dispatcherClose(loop, {
    actingNow,
    ownTicket,
    // By the ticket it is about, so also one started by hand, or under another entry's name.
    isGoing: (issue) =>
      Effect.map(
        T3.runs({ workflow: ticketWorkflow, subject: issue, status: GOING, limit: 1 }),
        (runs) => runs.length > 0,
      ),
    off: OFF,
  });

  workflow(
    PROPOSALS,
    {
      version: 1,
      title: "A dispatcher's proposal",
      description:
        "Asks the owner to approve a ticket a project's dispatcher wrote, then files it.",
      outcome: (done: { readonly text: string }) => done.text,
      payload: Schema.Struct({
        /** The V3 Studio project of the dispatcher's thread. */
        projectId: Schema.String,
        title: Schema.String,
        body: Schema.String,
        /** The ticket to change, by its web address; none files a new one. */
        ticket: Schema.optional(Schema.String),
        /** What a change changes, in a few words of the dispatcher's; one from before had none. */
        what: Schema.optional(Schema.String),
        replaces: Replaces,
      }),
      asks: PROPOSAL_ASKS,
      listed: "background",
    },
    Effect.fn(function* (proposal, run) {
      const what = proposal.what === undefined ? undefined : spelled(proposal.what);
      yield* T3.title(`Proposal: ${cut(what ?? spelled(proposal.title), 120)}`);
      const who = yield* acting(proposal);
      if (who === null) {
        return yield* stop("Only a project's dispatcher, while it is on, proposes its tickets");
      }
      const changing = proposal.ticket;
      const before =
        changing === undefined
          ? null
          : yield* step(
              "before",
              {
                returns: Schema.Struct({
                  displayKey: Schema.String,
                  unfit: Schema.NullOr(Schema.String),
                  // What the owner saw it say, so an edit while the card waited isn't overwritten.
                  // Optional so a proposal journaled before it was kept still replays.
                  title: Schema.optional(Schema.String),
                  body: Schema.optional(Schema.String),
                  // Optional for the same reason; absent too when the ticket never ran.
                  ran: Schema.optional(Schema.Struct({ line: Schema.String, yes: Schema.String })),
                  /** Said when it lacks one of the project's labels, which a Yes then gives it. */
                  marks: Schema.optional(Schema.String),
                  // Optional for the same reason.
                  issue: Schema.optional(T3.Issue),
                }),
                label: { title: "Reading the ticket it would change", ...kept },
              },
              Effect.gen(function* () {
                const detail = yield* issues.read({ project: who.project, url: changing });
                const last = (yield* triesOf(who.name, detail))[0];
                return {
                  displayKey: detail.displayKey,
                  unfit: (yield* unfit(who, changing, detail)) ?? null,
                  title: detail.title,
                  body: detail.body,
                  issue: yield* asIssue(detail),
                  ...(lacked(detail, who.labels).length === 0
                    ? {}
                    : {
                        // A ticket whose run merged starts no more.
                        marks: `Yes also marks it for the workflows${last?.status === "completed" ? "" : ", so it can be started"}.`,
                      }),
                  ...(last === undefined
                    ? {}
                    : {
                        ran: ranBefore(
                          detail.displayKey,
                          last,
                          // One about the ticket on another tracker reads no change made here.
                          ticketOf(last)?.tracker === detail.tracker &&
                            Option.isSome(yield* followsTicket(last.id).get),
                        ),
                      }),
                };
              }),
            );
      if (before?.unfit != null) return yield* stop(before.unfit);
      // Trimmed before the card shows it, as a tracker keeps it: the owner approves what is filed.
      const text = { title: proposal.title.trim(), body: proposal.body.trim() };
      const card = ask("proposal", {
        kind: "proposal",
        label: { title: "Asking the owner to approve it" },
        title: cut(
          before === null
            ? `File this ticket? ${spelled(text.title)}`
            : what === undefined
              ? `Change ${before.displayKey} to read like this?`
              : `Change ${before.displayKey}? ${what}`,
          200,
        ),
        choices: [
          {
            value: "Yes",
            description:
              before === null
                ? "File it as written; the dispatcher may then start its run."
                : (before.ran?.yes ??
                  "Change it as written; the dispatcher may then start its run."),
          },
          { value: "No", description: "Leave it; nothing is filed or changed." },
        ],
        data: {
          body: [before?.ran?.line, before?.marks, shown(text)]
            .filter((line) => line !== undefined)
            .join("\n\n"),
        },
        timeout: PROPOSAL_WAITS,
      });
      // One open card to change a ticket at a time: a Yes to an older one would file words the
      // dispatcher no longer stands by, and leave the newer one out of date.
      const answer = yield* inPlace(run, "proposal", card, {
        replaces: proposal.replaces,
        // A run from before `issue` takes none back; a newer one still takes back its card.
        ...(before?.issue === undefined
          ? {}
          : {
              changes: {
                ticket: before.issue,
                workflow: PROPOSALS,
                keyPrefix: keys.dispatcherProposals(proposal.projectId),
              },
            }),
      });
      if (Option.isNone(answer)) {
        const nothing = `so nothing was ${changing === undefined ? "filed" : "changed"}`;
        return yield* unanswered(run, "proposal", {
          ranOut: `The owner didn't answer within ${PROPOSAL_WAITS}, ${nothing}`,
          takenBack: `It was taken back before the owner answered, ${nothing}`,
        });
      }
      // Only an app the owner signed in to records a session: a Yes from the CLI, an MCP client
      // or a thread is no one's.
      const session = answer.value.answeredBySession;
      const answered = answer.value.answeredAt;
      if (answer.value.choice !== "Yes") return { text: "The owner said no" };
      if (typeof session !== "string" || session === "") {
        return {
          text: `Not ${changing === undefined ? "filed" : "changed"}: the Yes came from no app the owner signed in to`,
        };
      }
      // A new ticket is filed in a step of its own, so a later step's failure never files twice.
      // Each acts for the dispatcher as it is when the owner answers, not as it was days before.
      const filed =
        changing !== undefined
          ? { url: changing }
          : yield* step(
              "file",
              {
                returns: Schema.Union([
                  Schema.Struct({ url: Schema.String }),
                  Schema.Struct({ refused: Schema.String }),
                ]),
                label: { title: "Filing the ticket" },
              },
              Effect.gen(function* () {
                const now = yield* actingNow(proposal.projectId);
                if (now === null) return { refused: OFF };
                const created = yield* issues.create({
                  project: now.project,
                  title: text.title,
                  body: text.body,
                  labels: now.labels,
                });
                return { url: created.url };
              }),
            );
      if ("refused" in filed) return { text: `Not filed: ${filed.refused}` };
      const written = yield* step(
        "write",
        {
          returns: Schema.Union([
            Schema.Struct({ refused: Schema.String }),
            Schema.Struct({
              name: Schema.String,
              displayKey: Schema.String,
              scope: Schema.String,
              key: Schema.String,
              url: Schema.String,
              title: Schema.String,
              body: Schema.String,
            }),
          ]),
          label: {
            title: changing === undefined ? "Reading what was filed" : "Changing the ticket",
          },
        },
        Effect.gen(function* () {
          const now = yield* actingNow(proposal.projectId);
          if (now === null) return { refused: OFF };
          const ticket = { project: now.project, url: filed.url };
          if (changing !== undefined) {
            // The card may have waited days: changed only if it is still the project's and open,
            // and still reads as it did when asked, or already as approved (this step retried).
            const current = yield* issues.read(ticket);
            const refused = yield* unfit(now, filed.url, current);
            if (refused !== undefined) return { refused };
            // Exactly, so even a change of spacing counts. Already as proposed: this step changed
            // it and was retried.
            const unedited = before?.title === current.title && before.body === current.body;
            const asSent = reads(current, text);
            if (before?.title !== undefined && !unedited && !asSent) {
              return {
                refused: `${current.displayKey} was edited while the card waited: propose it again`,
              };
            }
            yield* issues.update(ticket, text);
          }
          // As the tracker keeps it, which is what a start compares with.
          const detail = yield* issues.read(ticket);
          return {
            name: now.name,
            displayKey: detail.displayKey,
            scope: detail.scope,
            key: detail.key,
            url: detail.url,
            title: detail.title,
            body: detail.body,
          };
        }),
      );
      if ("refused" in written) {
        return {
          text: `${changing === undefined ? "Filed, but not approved" : "Not changed"}: ${written.refused}`,
        };
      }
      // As the owner saw it: a tracker that changed more than how it keeps Markdown holds text the
      // Yes wasn't for, so a start then needs a permit or the owner's answer.
      const asApproved = reads(written, text);
      yield* step(
        "approved",
        { returns: Schema.Void, label: { title: "Keeping the owner's Yes", ...kept } },
        asApproved
          ? Effect.flatMap(Effect.sync(Date.now), (now) =>
              approvalOf(written.name, written).set({
                url: written.url,
                title: written.title,
                body: written.body,
                sessionId: session,
                at: new Date(now).toISOString(),
                ...(answered === undefined ? {} : { answered }),
              }),
            )
          : Effect.void,
      );
      const did = before === null ? "Filed" : "Changed";
      const outcome = asApproved
        ? `${did} ${written.displayKey}, approved`
        : `${did} ${written.displayKey}, but the tracker keeps its text otherwise than the owner saw it, so it isn't approved`;
      if (changing === undefined) return { text: outcome };
      // A step of its own, after the Yes is kept: a tracker that can't set them undoes neither.
      const marked = yield* step.try(
        "labels",
        {
          returns: Schema.Struct({ refused: Schema.NullOr(Schema.String) }),
          retry: { times: 3, schedule: Schedule.exponential("1 second") },
          label: { title: "Giving the ticket the project's labels it lacks", ...kept },
        },
        Effect.gen(function* () {
          const now = yield* actingNow(proposal.projectId);
          if (now === null) return { refused: OFF };
          const ticket = { project: now.project, url: written.url };
          const current = yield* issues.read(ticket);
          const lacks = lacked(current, now.labels);
          if (lacks.length === 0) return { refused: null };
          const refused = yield* unfit(now, written.url, current);
          if (refused !== undefined) return { refused };
          // A tracker takes the whole set, so those it has go with them.
          yield* issues.update(ticket, {
            labels: [...current.labels.map(({ name }) => name), ...lacks],
          });
          // Read back, as a start will: one that takes the write may still not keep every label.
          const left = lacked(yield* issues.read(ticket), now.labels);
          return {
            refused: left.length === 0 ? null : `the tracker didn't keep ${left.join(", ")}`,
          };
        }),
      );
      const unmarked =
        marked.outcome === "failed"
          ? `the tracker refused it: ${marked.reason}`
          : marked.value.refused;
      return {
        text:
          unmarked === null
            ? outcome
            : `${outcome}. It lacks your project's labels, so it can't be started until it has them: ${unmarked}`,
      };
    }),
  );

  workflow(
    SITES,
    {
      version: 1,
      title: "A site for a dispatcher",
      description: "Asks the owner to let a project's dispatcher reach an internet site.",
      outcome: (done: { readonly text: string }) => done.text,
      payload: Schema.Struct({
        projectId: Schema.String,
        /** The site's whole name, which the server checked. */
        site: Schema.String,
        /** Why the dispatcher wants it, in its own words. */
        why: Schema.String,
        replaces: Replaces,
      }),
      asks: { site: "Allow a site" },
      listed: "background",
    },
    Effect.fn(function* ({ projectId, site, why, replaces }, run) {
      yield* T3.title(`Site: ${site}`);
      const who = yield* acting({ projectId });
      if (who === null) {
        return yield* stop("Only a project's dispatcher, while it is on, asks for sites");
      }
      const another = yield* step(
        "another",
        { returns: Schema.Boolean, label: { title: "Looking for another card for it", ...kept } },
        Effect.map(
          T3.runs({
            workflow: SITES,
            keyPrefix: `${keys.dispatcherSites(projectId)}${site}/`,
            status: GOING,
          }),
          // Newest first: the oldest going one asks, but for the one this replaces.
          (all) => {
            const others = all.filter((one) => one.id !== replaces?.run);
            return others.length > 0 && others[others.length - 1]?.id !== run.id;
          },
        ),
      );
      if (another) return yield* stop(`The owner has a card for ${site} already`);
      const card = ask("site", {
        kind: "site",
        label: { title: "Asking the owner to allow the site" },
        title: `Let ${who.name}'s dispatcher reach ${site}?`,
        choices: [
          { value: "Allow this site", description: `It may use ${site} from now on.` },
          {
            value: "Allow all sites from now on",
            description:
              "It may use every public site without asking, except those you said no to.",
          },
          { value: "No", description: `${site} stays closed, and it can't ask again.` },
        ],
        data: {
          body: `It says why: ${inline(spelled(why))}\n\nA site you allow could receive this project's code. You can change your answer in the project's workflow settings.`,
        },
        timeout: PROPOSAL_WAITS,
      });
      const answer = yield* inPlace(run, "site", card, { replaces });
      if (Option.isNone(answer)) {
        return yield* unanswered(run, "site", {
          ranOut: `The owner didn't answer within ${PROPOSAL_WAITS}, so ${site} stays closed`,
          takenBack: `It was taken back before the owner answered, so ${site} stays closed`,
        });
      }
      const by = answer.value;
      if (typeof by.answeredBySession !== "string" || by.answeredBySession === "") {
        return {
          text: `${site} stays closed: the answer came from no app the owner signed in to`,
        };
      }
      const change = SITE_ANSWERS[by.choice];
      const saved = yield* step(
        "save",
        {
          returns: Schema.Union([
            Schema.Struct({ shut: Schema.NullOr(Schema.String) }),
            Schema.Struct({ refused: Schema.String }),
          ]),
          label: { title: "Saving the answer in the project's settings" },
        },
        Effect.gen(function* () {
          // The card may have waited days: saved for the entry whose dispatcher is on now.
          const now = yield* actingNow(projectId);
          if (now === null) return { refused: OFF };
          // Another save may have moved the entry since: it is looked at again as this one is made.
          const made: { after?: ReturnType<typeof afterAnswer> } = {};
          yield* loop.save(
            (settings) => {
              const entry = settings.entries[now.name];
              const after = afterAnswer(entry, projectId, site, change);
              made.after = after;
              if (entry === undefined || after === undefined) return settings;
              return {
                shared: settings.shared,
                entries: { ...settings.entries, [now.name]: { ...entry, values: after.values } },
              };
            },
            by,
            `Answered a card about ${site}`,
          );
          return made.after === undefined ? { refused: OFF } : { shut: made.after.shut };
        }),
      );
      if ("refused" in saved) return { text: `${site} stays closed: ${saved.refused}` };
      if (change === "no") return { text: `The owner said no to ${site}` };
      const allowed = `The owner allowed ${change === "all" ? "all sites from now on" : site}`;
      return {
        text:
          saved.shut === null
            ? allowed
            : `${allowed}, but ${site} stays closed: the settings still refuse ${saved.shut}`,
      };
    }),
  );

  workflow(
    WAKES,
    {
      version: 1,
      title: "A dispatcher's wake-up",
      description: "Waits as long as a project's dispatcher asked, then wakes it.",
      // The watcher tells the dispatcher this run's end, and these words with it.
      outcome: (done: { readonly text: string }) => done.text,
      payload: Schema.Struct({
        projectId: Schema.String,
        minutes: Schema.Number,
        /** What it is for, in the dispatcher's own words. */
        text: Schema.String,
      }),
      listed: "background",
    },
    Effect.fn(function* ({ projectId, minutes, text }) {
      const who = yield* acting({ projectId });
      if (who === null) {
        return yield* stop("Only a project's dispatcher, while it is on, sets itself a wake-up");
      }
      yield* T3.title(`Wake-up: ${cut(spelled(text), 120)}`);
      yield* sleep("until", Duration.minutes(minutes));
      return { text };
    }),
  );

  workflow(
    "loop-dispatcher-start",
    {
      version: 1,
      title: "A dispatcher's start",
      description: "Starts a ticket's run for a project's dispatcher, if the owner allows it.",
      outcome: (done: { readonly text: string }) => done.text,
      payload: Schema.Struct({
        projectId: Schema.String,
        /** The ticket, by its web address. */
        ticket: Schema.String,
      }),
      listed: "background",
    },
    Effect.fn(function* (asked, run) {
      if ((yield* acting(asked)) === null) {
        return yield* stop("Only a project's dispatcher, while it is on, starts its runs");
      }
      // Checked and started in one step: run again after a restart, it checks again. One of the
      // project's at a time, so two never both find a place under the owner's number. A start
      // that pauses gives its place back, so it holds up no later one, and checks again on resume.
      const done = yield* within(
        keys.dispatcherTurns(asked.projectId),
        { limit: 1 },
        step(
          "start",
          {
            returns: Schema.Union([
              Schema.Struct({ started: Schema.String }),
              Schema.Struct({ refused: Schema.String }),
            ]),
            label: { title: "Checking the owner allows it, and starting the ticket's run" },
          },
          Effect.gen(function* () {
            // The owner's settings as they are now: a start resumed later checks them again.
            const who = yield* actingNow(asked.projectId);
            if (who === null) return { refused: OFF };
            const detail = yield* issues.read({ project: who.project, url: asked.ticket });
            const issue: Issue = yield* asIssue(detail);
            const refused = yield* unfit(who, asked.ticket, detail);
            if (refused !== undefined) return { refused };
            // With the loop's labels the owner set.
            if (lacked(detail, who.labels).length > 0) {
              return {
                refused: `${detail.displayKey} lacks your project's loop labels: ${who.labels.join(", ")}`,
              };
            }
            const tries = yield* triesOf(who.name, issue);
            const last = tries[0];
            if (tries.some(going)) {
              return { refused: `${detail.displayKey}'s run is already going` };
            }
            if (tries.some((one) => one.status === "completed")) {
              return {
                refused: `${detail.displayKey}'s run merged its pull request, so it doesn't start again`,
              };
            }
            const attempt = (last?.attempt ?? 0) + 1;
            const key = keys.ticketRun(who.name, issue, attempt);
            const p = yield* readProject(loop, who.name);
            const approval = approvalOf(who.name, issue);
            const isYes = (kept: typeof Approval.Type) =>
              matches(kept, detail) && covers(kept, last, key);
            const approved = Option.exists(yield* approval.get, isYes);
            // A permit picks a ticket up once: after its run ended, only the owner's new Yes does.
            if (!approved && last !== undefined) {
              return {
                refused: `${detail.displayKey} ran before, and that run ${ENDINGS[last.status] ?? "ended"}: it starts again only on the owner's Yes to it as it reads now, given after that run ended. Propose it again, changed or as it reads`,
              };
            }
            const permitted =
              approved ||
              (yield* (
                warden
                  .allows(p.warden, {
                    run: run.id,
                    principal: ticketWorkflow,
                    action: "run_workflow",
                    repo: p.repo,
                  })
                  // A warden that can't be asked permits nothing.
                  .pipe(Effect.orElseSucceed(() => false))
              ));
            if (!permitted) {
              return {
                refused: `The owner hasn't said yes to ${detail.displayKey} as it reads now, and no permit lets the loop pick up ${p.repo}'s tickets: propose it first`,
              };
            }
            const goingNow = yield* goingRuns(who.name, who.project);
            if (goingNow.length >= who.runs) {
              return {
                refused: `${goingNow.length} runs are going, the owner's number is ${who.runs}: wait for one to end`,
              };
            }
            if (last !== undefined) {
              // Merged by hand after its run ended, or by a run cancelled just after its merge.
              // Every run's branch by its number: the list may no longer give the oldest runs.
              const branches = branchesOf(issue, last.attempt);
              const merged = (yield* github.pullsFrom(p.github, p.repo, branches)).find(
                (pull) => pull.state === "merged",
              );
              if (merged !== undefined) {
                return {
                  refused: `${detail.displayKey}'s pull request #${merged.number} is merged, so it doesn't start again`,
                };
              }
            }
            if (approved) {
              // Used before the start: this step run again after a restart starts the same key,
              // which is one run, and no other start can take this Yes.
              let took = false;
              yield* approval.update((kept) => {
                took = Option.exists(kept, isYes);
                return Option.getOrUndefined(
                  Option.map(kept, (value) => (took ? { ...value, used: key } : value)),
                );
              });
              if (!took) {
                return {
                  refused: `the owner's Yes to ${detail.displayKey} changed just now: start it again`,
                };
              }
            }
            const started = yield* start(
              ticket,
              { project: who.name, issue, ...(attempt === 1 ? {} : { attempt }) },
              { key, subject: issue },
            );
            // Its key has a run the list no longer gives.
            if (!started.created) {
              return { refused: `${detail.displayKey}'s run has already run and ended` };
            }
            return { started: `${issue.displayKey}${attempt === 1 ? "" : " again"}` };
          }),
        ),
      );
      return "refused" in done
        ? { text: `Not started: ${done.refused}` }
        : { text: `Started ${done.started}` };
    }),
  );
};
