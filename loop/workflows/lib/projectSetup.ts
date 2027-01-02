// `loop-project-setup`: checks the choices the owner kept or changed, asks once with all of them on
// one card, and after the Yes does each part and reads it back. Root's part comes first: the warden
// reads the Yes there itself, so nothing at all changes on one that doesn't count. A part that can't
// be done says what is missing, and a setup started again goes on from there.
import type {
  PROJECT_SETUP_QUESTION,
  PROJECT_SETUP_WORKFLOW,
} from "@t3tools/contracts/projectSetup";

import { projectFirstTicket, projectSetupTurns } from "./keys.ts";
import {
  cardBody,
  cardProblems,
  listWords,
  type ProjectSettings,
  sameList,
} from "./projectCard.ts";
import { asked, readFacts, readImage } from "./projectFacts.ts";
import * as files from "./projectFiles.ts";
import * as github from "./projectGitHub.ts";
import { appOn } from "./github.ts";
import { ARCHIVE, readIndex } from "./projectPackages.ts";
import * as programs from "./projectPrograms.ts";
import { LastSetup, lastSetup } from "./projectProposal.ts";
import {
  blockedIn,
  githubOf,
  hasStates,
  isHeld,
  problemsOf,
  sameImage,
  serverOf,
  settingsOf,
} from "./projectRules.ts";
import {
  Choices,
  type Facts,
  LoopApp,
  Note,
  type Part,
  Problem,
  Repository,
  Result,
  Settings,
} from "./projectSchemas.ts";
import { loadMachine, type Loop } from "./projects.ts";
import { sameText } from "./sameText.ts";

const { step, ask, sleep, stop, questionEnd, withdraw, within, store, issues, bindTickets } = T3;

const SETUP: typeof PROJECT_SETUP_WORKFLOW = "loop-project-setup";
const QUESTION: typeof PROJECT_SETUP_QUESTION = "setup";
/** The kind and the choice the warden looks for (`loop/warden/src/project.rs`). */
const KIND = "project";
const YES = "Set up";
const STOP_WAITING = "Stop waiting";
const WAITS = "7 days";

/** How long it waits between looks; tests give shorter ones. */
export const TIMES = {
  /** Between two looks whether an App was let in, in the first hour and after it. */
  look: 60_000,
  laterLook: 10 * 60_000,
  /** Between two tries while something is at work, each of which waits too, and how many tries. */
  busy: 2 * 60_000,
  tries: 96,
  /** Before it builds a workspace again as Ubuntu's archive didn't answer, and how often it does. */
  archive: 5 * 60_000,
  archiveTries: 3,
};
type Times = typeof TIMES;

const GROUP = { group: "Setting up" };
const PARTS = {
  workspace: "Its workspace",
  server: "The server's settings",
  app: "GitHub access for the workflows",
  commit: "The repository's first commit",
  files: "Its folders and instructions",
  tickets: "Where its tickets live",
  settings: "The workflows' settings",
  rules: "GitHub's branch rules",
  ticket: "The first ticket",
  check: "Reading it all back",
} as const;
type PartName = keyof typeof PARTS;
/** The line of a step whose part is missing: the list shows a tick beside it all the same. */
const missed = (name: PartName) =>
  `Missing: ${PARTS[name].replace(/^(The|Its|Reading|Where) /, (word) => word.toLowerCase())}`;

const Ready = Schema.Struct({
  settings: Settings,
  choices: Choices,
  repository: Repository,
  app: LoopApp,
  /** The clone on this server has no commit yet, so it needs GitHub's first one. */
  bare: Schema.Boolean,
  /** The installations of the loop's App and of the warden's on the repository's account. */
  installations: Schema.Struct({ loop: Schema.Number, gate: Schema.NullOr(Schema.Number) }),
});
type Ready = typeof Ready.Type;

/** The settings as the question keeps them. */
const asJson = (settings: ProjectSettings) =>
  JSON.parse(JSON.stringify(settings)) as typeof Schema.Json.Type;

/** Whether something stands in the way that is no choice's fault. */
const stands = (problems: ReadonlyArray<Problem>) => problems.some(({ choice }) => choice === null);
const count = (missing: number) => (missing === 1 ? "One thing is" : `${missing} things are`);
/** A completed run in one plain line. */
export const setupLine = (result: Result) => {
  switch (result.state) {
    case "ready":
      return "Set up.";
    case "incomplete":
      return `${count(result.parts.filter(({ state }) => state === "missing").length)} missing.`;
    case "declined":
      return `Nothing was set up: ${result.text}`;
    case "refused":
      if (stands(result.problems)) {
        return "Nothing was set up: something has to be put right first.";
      }
      return `Nothing was set up: ${
        result.problems.length === 1
          ? "one choice doesn't"
          : `${result.problems.length} choices don't`
      } fit.`;
  }
};

/** What a part came to: a note alone says what is missing. */
const Came = Schema.Struct({
  done: Schema.Boolean,
  note: Note,
  /** The choice to change for it. */
  choice: Schema.optional(Schema.String),
});
type Came = typeof Came.Type;
const done = (text: string, url?: string): Came => ({
  done: true,
  note: { text, ...(url === undefined ? {} : { url }) },
});
const missing = (text: string, todo?: string, url?: string): Came => ({
  done: false,
  note: { text, ...(todo === undefined ? {} : { todo }), ...(url === undefined ? {} : { url }) },
});
const AGAIN = "Start the setup again with the same choices.";

/** One line of an error's words, for a person to read. */
const line = (text: string) => {
  const one = text
    .replace(/[^\x20-\x7e]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return one.length <= 300 ? one : `${one.slice(0, 299)}...`;
};
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** Does a part as one step, whose failure is only that the part is missing. */
const part = <E>(
  name: PartName,
  doing: string,
  code: Parameters<typeof step.try<Came, Came, E>>[2],
) =>
  Effect.map(
    step.try(
      name,
      {
        returns: Came,
        label: {
          title: doing,
          ...GROUP,
          outcome: (end) =>
            end.outcome === "done" && end.value.done ? end.value.note.text : missed(name),
        },
      },
      code,
    ),
    (end): Came =>
      end.outcome === "done"
        ? end.value
        : missing(`It couldn't be done. ${sentence(line(end.reason))}`, AGAIN),
  );

/**
 * Asks the owner to let a GitHub App into the repository and looks for it meanwhile: once `look`
 * gives something the question goes away by itself. Undefined when they stopped waiting.
 */
const letIn = Effect.fn("letIn")(function* <A, I>(
  run: { readonly id: string },
  which: "loop" | "gate",
  repo: string,
  slug: string,
  times: Times,
  found: Codec<A, I>,
  look: () => Promise<A | undefined>,
) {
  const name = `access/${which}`;
  const card = { run: run.id, name };
  const [, seen] = yield* Effect.all(
    [
      ask(name, {
        kind: "access",
        title: `Let the GitHub App ${slug} into ${repo}?`,
        choices: [
          { value: STOP_WAITING, description: "Go on without it. You can start the setup again." },
        ],
        data: {
          onlyYou: true,
          body: `${
            which === "gate"
              ? "The server's own GitHub App can't reach the repository, so no agent could work in it and no merge could be checked."
              : "The workflows' GitHub App can't reach the repository, so they couldn't merge into it."
          } Open the link, pick the account, and add the repository under the repositories the App may use. This goes on by itself once it is done.`,
        },
        links: [
          {
            label: `Open ${slug} on GitHub`,
            url: `https://github.com/apps/${slug}/installations/new`,
          },
        ],
        timeout: WAITS,
        label: { title: "Waiting for you to let the App in", ...GROUP },
      }),
      step(
        `${name}/look`,
        {
          returns: Schema.NullOr(found),
          label: { title: "Looking whether the App was let in", bookkeeping: true },
        },
        Effect.gen(function* () {
          let state = "none";
          for (let looks = 0; ; looks++) {
            state = (yield* questionEnd(card)).state;
            if (state !== "none" && state !== "open") return null;
            yield* Effect.sleep(looks < 60 ? times.look : times.laterLook);
            // One look that fails says nothing: the next may not.
            const seen = yield* asked(look).pipe(Effect.orElseSucceed(() => undefined));
            if (seen === undefined) continue;
            yield* withdraw({ ...card, reason: "The GitHub App was let in" });
            return seen;
          }
        }),
      ),
    ],
    { concurrency: "unbounded" },
  );
  return seen ?? undefined;
});

const notIn = (slug: string, repo: string) =>
  missing(
    `The GitHub App ${slug} can't reach ${repo}.`,
    `Let it in on GitHub. Then: ${AGAIN}`,
    `https://github.com/apps/${slug}/installations/new`,
  );
const lacks = (slug: string, permissions: ReadonlyArray<string>) =>
  missing(
    `The GitHub App ${slug} lacks permissions it needs: ${permissions.join(", ")}.`,
    "Give the App these permissions on GitHub, accept them for your account, and start the setup again.",
    `https://github.com/settings/apps/${slug}/permissions`,
  );

/**
 * Has root build and try the project's own workspace, before anything on the server changes. One that
 * can't be built leaves all as it is, and is built again when only Ubuntu's archive was out of reach.
 * Undefined when no Yes counted.
 */
const buildIt = Effect.fn("buildIt")(function* (
  run: { readonly id: string },
  { checkout, image }: ProjectSettings,
  times: Times,
) {
  let archiveTries = 0;
  for (let nth = 1; ; nth++) {
    const tried = yield* step.try(
      `workspace/${nth}`,
      {
        returns: programs.Built,
        label: {
          title: "Building its workspace",
          ...GROUP,
          bookkeeping: { onceDone: (end) => end.outcome === "done" && end.value.end === "busy" },
          outcome: (end) =>
            end.outcome === "done" && end.value.end === "done"
              ? "It is built, and it starts"
              : end.outcome === "done" &&
                  end.value.end === "failed" &&
                  end.value.why === programs.NO_ARCHIVE
                ? "Ubuntu's archive didn't answer"
                : missed("workspace"),
        },
      },
      asked(async () => {
        // The server takes the commit's files from the project's folder.
        if (image !== undefined) await programs.fetchAll(checkout);
        return programs.build(run.id);
      }),
    );
    const said: programs.Built =
      tried.outcome === "done" ? tried.value : { end: "failed", why: tried.reason };
    switch (said.end) {
      case "done":
        return done(
          image === undefined
            ? "It is built, and it has all that you picked."
            : `It is built from ${image.path}.`,
        );
      case "no yes":
        return undefined;
      case "failed":
        if (said.why === programs.NO_ARCHIVE && archiveTries < times.archiveTries) {
          archiveTries++;
          yield* sleep(`workspace/${nth}/wait`, times.archive, {
            label: {
              title: "Ubuntu's archive doesn't answer: waiting a little, then trying again",
              ...GROUP,
            },
          });
          continue;
        }
        if (said.why.includes(programs.NO_ARCHIVE)) {
          return missing(
            "It couldn't be built, as Ubuntu's archive, where its packages come from, was out of reach.",
            "Start the setup again later with the same choices.",
          );
        }
        // What the file does is for the owner to change. The rest is for the server.
        if (said.why.startsWith("the image file ")) {
          return {
            ...missing(
              `It couldn't be built. ${sentence(line(said.why.replace(/^t/, "T")))}`,
              "Change the file and merge that, then look at the project again. Or pick tools from Ubuntu instead.",
            ),
            choice: "image",
          };
        }
        // Which package it was is for the owner to change. The rest is for the server.
        return /^(?:Ubuntu has no package called |the list: |[a-z0-9][a-z0-9+.-]+: )/.test(said.why)
          ? {
              ...missing(
                sentence(line(said.why)),
                "Take it, or the tool that needs it, off the project's tools. Then start the setup again.",
              ),
              choice: "packages",
            }
          : missing(
              `It couldn't be built.${said.why === "" ? "" : ` The server says: ${sentence(line(said.why))}`}`,
              AGAIN,
            );
      case "busy":
        if (nth >= times.tries) {
          return missing("The server was at work all the time.", `${AGAIN} It waits again.`);
        }
        yield* sleep(`workspace/${nth}/wait`, times.busy, {
          label: { title: "Waiting until the server is done with another change", ...GROUP },
        });
    }
  }
});

/** Has root put the project in the server's settings, however long that has to wait. */
const onServer = Effect.fn("onServer")(function* (
  run: { readonly id: string },
  ready: Ready,
  times: Times,
) {
  const { repo } = ready.settings;
  const add = (nth: number) =>
    step.try(
      `server/${nth}`,
      {
        returns: programs.Added,
        label: {
          title: "Adding it to the server when it is idle",
          ...GROUP,
          // The tries that only waited are no news.
          bookkeeping: { onceDone: (end) => end.outcome === "done" && end.value.end === "busy" },
          outcome: (end) =>
            end.outcome === "failed"
              ? missed("server")
              : end.value.end === "done"
                ? end.value.app.lacks.length > 0
                  ? "Missing: permissions of the server's GitHub App"
                  : "The server has it in its settings"
                : end.value.end === "no access"
                  ? "Missing so far: access for the server's GitHub App"
                  : missed("server"),
        },
      },
      asked(() => programs.add(run.id)),
    );
  let looked = false;
  for (let nth = 1; ; nth++) {
    const tried = yield* add(nth);
    let said: programs.Added =
      tried.outcome === "done" ? tried.value : { end: "failed", reached: false, why: tried.reason };
    if (said.end === "no access") {
      if (looked) return { came: notIn(said.app.slug, repo) };
      looked = true;
      const { gate } = ready.installations;
      const { slug } = said.app;
      // GitHub lets some sign-ins add a repository to an App that is installed. Then no one is asked.
      const wasLetIn = yield* step(
        "access/gate/try",
        {
          returns: Schema.Boolean,
          label: { title: "Letting the server's App in", bookkeeping: true },
        },
        gate === null
          ? Effect.succeed(false)
          : asked(() => github.letIn(gate, ready.repository.id)).pipe(
              Effect.orElseSucceed(() => false),
            ),
      );
      if (wasLetIn) continue;
      const seen = yield* letIn(run, "gate", repo, slug, times, programs.Added, async () => {
        // Without its wait, so that the question goes away as soon as the App is in.
        const next = await programs.add(run.id, true);
        return next.end === "no access" || ("reached" in next && !next.reached) ? undefined : next;
      });
      if (seen === undefined) return { came: notIn(slug, repo) };
      said = seen;
    }
    switch (said.end) {
      case "done":
        return {
          gateApp: said.app.id,
          came:
            said.app.lacks.length > 0
              ? lacks(said.app.slug, said.app.lacks)
              : done("The server has it in its settings."),
        };
      case "no yes":
        return undefined;
      case "no access":
        return { came: notIn(said.app.slug, repo) };
      case "failed":
        return {
          came: missing(
            `The server didn't take it.${said.why === "" ? "" : ` It says: ${sentence(line(said.why))}`}`,
            "Put that right on the server. Then start the setup again with the same choices.",
            "https://github.com/horststaley/v3studio/blob/main/loop/update/README.md#v3studio-project",
          ),
        };
      case "busy":
        if (nth >= times.tries) {
          return {
            came: missing(
              "Something was at work on the server all the time.",
              `${AGAIN} It waits again.`,
            ),
          };
        }
        yield* sleep(`server/${nth}/wait`, times.busy, {
          label: { title: "Waiting until no agent is at work", ...GROUP },
        });
    }
  }
});

/** The loop's App as it is now. The rules name the App that was checked, so another one won't do. */
const appNow = async ({ settings, app }: Ready) => {
  const machine = loadMachine();
  if (machine === undefined) throw new Error("The workflows' settings on the server are gone");
  const now = await appOn(machine.github, settings.repo);
  if (now.id !== app.id) throw new Error("The workflows have another GitHub App by now");
  return now;
};

const firstTicketOf = (project: string) =>
  store.entry(projectFirstTicket(project), Schema.Struct({ url: Schema.String }));
/** The tracker's states as the first ticket has them: a list may not show a new one yet. */
const statesOf = Effect.fn("statesOf")(function* ({ project, states }: Facts) {
  const filed = Option.getOrUndefined(yield* firstTicketOf(project).get);
  if (filed === undefined) return states;
  const ticket = yield* Effect.option(issues.read({ project, url: filed.url }));
  const values = Option.isSome(ticket) ? ticket.value.states.map(({ name }) => name) : [];
  return values.length === 0 ? states : { values, problem: null, typed: false };
});

const READ_BACK = ["server", "app", "files", "tickets", "settings", "states", "rules"] as const;
/** The parts whose effect is no longer to be seen, read again from where each is kept. */
const readBack = Effect.fn("readBack")(function* (
  loop: Loop,
  ready: Ready,
  rules: github.RulesFor | undefined,
) {
  const { settings, choices } = ready;
  const facts = yield* readFacts(loop, settings.project, choices);
  // What can't be read says nothing of a part, so then this step fails with why.
  const unread =
    facts === null
      ? "V3 Studio has no such project any more"
      : "problem" in facts.server
        ? "The server's settings couldn't be read"
        : "problem" in facts.app
          ? facts.app.problem.text
          : choices.tickets !== undefined && facts.tickets === undefined
            ? "V3 Studio couldn't tell where its tickets live"
            : undefined;
  if (facts === null || unread !== undefined) return yield* Effect.fail(new Error(unread));
  const { held } = facts;
  // By what is set alone: a list to pick from may have changed since the Yes.
  const right = (names: ReadonlyArray<keyof typeof held>) =>
    names.every((name) => isHeld(facts, choices, name));
  const wrong: Array<(typeof READ_BACK)[number]> = [];
  const tools = (names: ReadonlyArray<string> | undefined) => [...(names ?? [])].toSorted().join();
  if (
    !right(["dailyUsdMicros", "checks", "workspace", "sites"]) ||
    (settings.packages !== undefined && tools(settings.packages) !== tools(held.packages)) ||
    (settings.packages !== undefined && held.image !== undefined) ||
    (settings.image !== undefined &&
      (settings.image.path !== held.image?.path || settings.image.commit !== held.image.commit)) ||
    choices.buildersChangeChecks !== (held.buildersChangeChecks === true)
  ) {
    wrong.push("server");
  }
  const app = "found" in facts.app ? facts.app.found : undefined;
  if (app?.reaches !== true || app.id !== ready.app.id) wrong.push("app");
  if (!files.filesThere(settings)) wrong.push("files");
  if (choices.tickets !== undefined && !sameList(choices.tickets, facts.tickets?.now)) {
    wrong.push("tickets");
  }
  if (
    !files.inList(settings.name) ||
    !right([
      "repo",
      "base",
      "planner",
      "builder",
      "reviewers",
      "labels",
      "started",
      "done",
      "instructions",
    ])
  ) {
    wrong.push("settings");
  }
  if (!hasStates(yield* statesOf(facts), choices)) wrong.push("states");
  if (rules !== undefined && !(yield* asked(() => github.rulesHold(rules)))) wrong.push("rules");
  return wrong;
});

const notStarted = (
  first: "workspace" | "server" | "app" | "commit" | "files" | "tickets" | "settings",
) =>
  missing(
    `Not started, as this comes first: ${PARTS[first].replace(/^(?!GitHub)./, (letter) => letter.toLowerCase())}.`,
    AGAIN,
  );

/** Has its tickets live where the owner chose, unless they were put elsewhere or are worked on. */
const placeTickets = Effect.fn("placeTickets")(function* (
  tickets: NonNullable<ProjectSettings["tickets"]>,
) {
  const moved = yield* bindTickets();
  switch (moved.state) {
    case "done":
      return done(`Its tickets live in ${listWords(tickets)}.`);
    case "elsewhere":
      return {
        ...missing(
          moved.now === null
            ? "Its tickets don't live any more where they did when you said Yes, so nothing changed."
            : `By now its tickets live in ${line(listWords(moved.now))}, and they stay there.`,
          "Look at the project again, choose where its tickets should live, and start a new setup.",
        ),
        choice: "tickets",
      };
    case "busy":
      return missing(
        `The workflows are at work on ${moved.runs === 1 ? "one of its tickets" : `${moved.runs} of its tickets`} where they live now, so they stay there.`,
        `Wait until that is done, or stop it. Then: ${AGAIN}`,
      );
  }
});

/** The first ticket, filed once: also by a run cut short between filing it and noting so. */
const fileTicket = Effect.fn("fileTicket")(function* (settings: ProjectSettings) {
  const { project, firstTicket: ticket, labels } = settings;
  const filed = firstTicketOf(project);
  const before = Option.getOrUndefined(yield* filed.get);
  if (before !== undefined) return done("The first ticket is filed already.", before.url);
  if (ticket === null) return done("No first ticket is wanted.");
  const { title, body } = ticket;
  let url: string | undefined;
  // Another ticket of the same title isn't it, so its text and labels count too.
  for (const one of yield* issues.list({ project, state: "open", labels, query: title })) {
    if (one.title !== title) continue;
    const detail = yield* issues.read(one);
    if (sameText(detail.body ?? "", body)) url = detail.url;
  }
  url ??= (yield* issues.create({ project, title, body, labels })).url;
  yield* filed.set({ url });
  return done(`Filed: ${ticket.title}.`, url);
});

/** Has the loop's App let into the repository; whether it is in, and what that came to. */
const loopsApp = Effect.fn("loopsApp")(function* (
  run: { readonly id: string },
  ready: Ready,
  times: Times,
) {
  const { repo } = ready.settings;
  const app = yield* step.try(
    "app",
    {
      returns: LoopApp,
      label: {
        title: "Letting the GitHub App in",
        ...GROUP,
        outcome: (end) =>
          end.outcome === "failed"
            ? missed("app")
            : !end.value.reaches
              ? `Missing so far: ${PARTS.app}`
              : end.value.lacks.length > 0
                ? "Missing: permissions of the workflows' GitHub App"
                : "The App can work in the repository",
      },
    },
    asked(async () => {
      const now = await appNow(ready);
      if (now.reaches || !(await github.letIn(ready.installations.loop, ready.repository.id)))
        return now;
      return appNow(ready);
    }),
  );
  let isIn = app.outcome === "done" && app.value.reaches;
  if (app.outcome === "done" && !isIn) {
    const look = async () => (await appNow(ready)).reaches || undefined;
    isIn = (yield* letIn(run, "loop", repo, app.value.slug, times, Schema.Boolean, look)) === true;
  }
  return {
    isIn,
    came:
      app.outcome === "failed"
        ? missing(`It couldn't be looked at. ${sentence(line(app.reason))}`, AGAIN)
        : !isIn
          ? notIn(app.value.slug, repo)
          : app.value.lacks.length > 0
            ? lacks(app.value.slug, app.value.lacks)
            : done("Both GitHub Apps have access."),
  };
});

/** Every part after the Apps, each on its own where it can be, into `came`. */
const theRest = Effect.fn("theRest")(function* (
  loop: Loop,
  ready: Ready,
  gateApp: number,
  isIn: boolean,
  answer: Parameters<Loop["save"]>[1],
  came: Map<PartName, Came>,
) {
  const { settings, repository } = ready;
  const { repo, base } = settings;
  const isDone = (name: PartName) => came.get(name)?.done === true;

  if (ready.bare) {
    came.set(
      "commit",
      yield* part(
        "commit",
        "Making the first commit",
        asked(async () => {
          const made = await github.firstCommit(repo);
          await programs.fetchAll(settings.checkout);
          return done(made ? `A README is on ${base}.` : `Commits are on ${base} already.`);
        }),
      ),
    );
  }

  came.set(
    "files",
    yield* part(
      "files",
      "Writing its folders and instructions",
      asked(async () =>
        files.addFiles(settings)
          ? done("Folders and instructions are in place.")
          : missing(
              "The folder for its instructions has others in it by now, and they stay.",
              "Start the setup again. If it says so again, move them out of there first.",
            ),
      ),
    ),
  );

  if (settings.tickets !== undefined) {
    // The settings name labels and states of this list, so it comes before them.
    came.set(
      "tickets",
      yield* part("tickets", "Choosing where its tickets live", placeTickets(settings.tickets)),
    );
  }

  const first = !isDone("files")
    ? "files"
    : settings.tickets !== undefined && !isDone("tickets")
      ? "tickets"
      : undefined;
  came.set(
    "settings",
    first !== undefined
      ? notStarted(first)
      : yield* part(
          "settings",
          "Adding it to the workflows' settings",
          Effect.gen(function* () {
            const takeBack = yield* asked(async () =>
              files.addToList(settings, repository.mergeMethod),
            );
            let on = false;
            yield* loop
              .save(
                (now) => {
                  const next = files.withProject(now, settings, repository.mergeMethod);
                  on = next.entries[settings.name]?.on === true;
                  return next;
                },
                answer,
                `Set up ${repo}`,
              )
              .pipe(Effect.tapError(() => Effect.sync(() => takeBack?.())));
            return done(
              on
                ? "The settings are in place, and you have it on already."
                : "The settings are in place, turned off.",
            );
          }),
        ),
  );

  const rules = {
    repo,
    base,
    checks: settings.checks,
    loopApp: ready.app.id,
    gateApp,
  } satisfies github.RulesFor;
  const before = !isIn ? "app" : ready.bare && !isDone("commit") ? "commit" : undefined;
  came.set(
    "rules",
    before !== undefined
      ? notStarted(before)
      : yield* part(
          "rules",
          "Setting GitHub's branch rules",
          Effect.map(
            asked(() => github.addRules(rules)),
            (added) =>
              added === "added"
                ? done(`The rules for ${base} are set.`)
                : added === "others"
                  ? missing(
                      `GitHub has rules of the same name for ${base}, which say something else and stay.`,
                      "Look at them there, and delete them if the setup should add its own.",
                      github.rulesPage(repo),
                    )
                  : missing(
                      `This server's sign-in to GitHub may not set rules for ${base}.`,
                      "Sign the server in as an administrator of the repository, or set the rules by hand. A private repository needs a paid GitHub plan for them.",
                      github.rulesPage(repo),
                    ),
          ),
        ),
  );

  if (settings.firstTicket !== null) {
    came.set(
      "ticket",
      !isDone("settings")
        ? notStarted("settings")
        : yield* part("ticket", "Filing the first ticket", fileTicket(settings)),
    );
  }

  const back = yield* step.try(
    "check",
    {
      returns: Schema.Array(Schema.Literals(READ_BACK)),
      label: {
        title: "Reading it all back",
        ...GROUP,
        outcome: (end) =>
          end.outcome === "failed"
            ? missed("check")
            : end.value.length > 0
              ? "Missing: something you chose isn't there"
              : [...came.values()].every((part) => part.done)
                ? "Everything is as you chose it"
                : "What is set up is as you chose it",
      },
    },
    readBack(loop, ready, isDone("rules") ? rules : undefined),
  );
  if (back.outcome === "failed") {
    came.set("check", missing(`It couldn't be read back. ${sentence(line(back.reason))}`, AGAIN));
    return;
  }
  for (const name of back.value) {
    if (name === "states") {
      if (isDone("settings")) {
        came.set(
          "settings",
          missing(
            "They are in place, but the tracker has no such state as you picked for a ticket.",
            "Pick one that it has in the workflows' settings, before you turn the project on.",
          ),
        );
      }
      continue;
    }
    if (isDone(name))
      came.set(name, missing("It was done, but it isn't there as you chose it.", AGAIN));
  }
});

const decidedOn = (facts: Facts, choices: Choices, text?: string): Ready | undefined => {
  const repository = githubOf(facts);
  const machine = loadMachine();
  if (repository === undefined || machine === undefined || "problem" in facts.app) return undefined;
  const app = facts.app.found;
  return {
    settings: settingsOf(facts, choices, text),
    choices,
    repository,
    app,
    bare: repository.empty || !facts.clone.commits,
    installations: {
      loop: machine.github.app.installation,
      gate: serverOf(facts)?.installations[app.account] ?? null,
    },
  };
};

/** What of the packages Ubuntu doesn't have. Those the project has already were in its list. */
const notUbuntus = async (facts: Facts, choices: Choices, archive: string) => {
  const has = new Set(facts.held.packages);
  const fresh = (choices.packages ?? []).filter((name) => !has.has(name));
  const snapshot = serverOf(facts)?.packages?.snapshot;
  if (fresh.length === 0 || snapshot === undefined) return [];
  const problem = (text: string) => ({ choice: "packages", text });
  try {
    const index = await readIndex(archive, snapshot);
    const gone = fresh.filter((name) => !index.has(name));
    return gone.length === 0
      ? []
      : [
          problem(
            `${gone.map((name) => `Ubuntu has no package called ${name}.`).join(" ")} Take ${gone.length === 1 ? "it" : "them"} off the project's tools, or pick others from the search.`,
          ),
        ];
  } catch (error) {
    return [
      problem(`${error instanceof Error ? error.message : String(error)}. Try again in a moment.`),
    ];
  }
};

/**
 * The image file picked with its text, or why no card can show it. It is the one at the newest commit
 * of the branch picked, which may be another than was offered, and the card names it. Only the one in
 * use stays at its commit, while the branch has that.
 */
const imagePicked = async (
  facts: Facts,
  choices: Choices,
): Promise<{
  readonly choices: Choices;
  readonly text?: string;
  readonly problems: ReadonlyArray<Problem>;
}> => {
  const { repo, base, image } = choices;
  if (image == null) return { choices, problems: [] };
  const problem = (text: string) => ({ choices, problems: [{ choice: "image", text }] });
  const newest = githubOf(facts)?.head ?? image.commit;
  const commits = sameImage(image, facts.held.image) ? [image.commit, newest] : [newest];
  try {
    for (const commit of commits) {
      const at = { ...choices, image: { path: image.path, commit } };
      const text = await readImage(repo, base, at.image);
      if (text !== undefined) {
        return { choices: at, text, problems: cardProblems(settingsOf(facts, at, text)) };
      }
    }
    return problem("The branch doesn't have that file. Pick another, or tools from Ubuntu.");
  } catch (error) {
    return problem(
      `${error instanceof Error ? error.message : String(error)}. Try again in a moment.`,
    );
  }
};

export const projectSetupWorkflow = (loop: Loop, times: Times = TIMES, archive: string = ARCHIVE) =>
  T3.workflow(
    SETUP,
    {
      version: 1,
      title: "Set up a project",
      description:
        "Shows all of a project's setup on one card, does it on your Yes and says what is missing.",
      outcome: setupLine,
      payload: Schema.Struct({ project: Schema.String, choices: Choices }),
      returns: Result,
      asks: { [KIND]: "Set up a project", access: "Let a GitHub App in" },
    },
    Effect.fn(function* ({ project, choices }, run) {
      yield* T3.tags([`project:${project}`]);
      const checked = yield* step(
        "choices",
        {
          returns: Schema.NullOr(
            Schema.Union([Schema.Struct({ problems: Schema.Array(Problem) }), Ready]),
          ),
          label: {
            title: "Checking every choice",
            outcome: (value) =>
              value === null
                ? "V3 Studio has no such project any more"
                : "problems" in value
                  ? stands(value.problems)
                    ? "Something has to be put right first"
                    : "Some choices don't fit"
                  : "Every choice fits",
          },
        },
        Effect.gen(function* () {
          const facts = yield* readFacts(loop, project, choices);
          if (facts === null) return null;
          const problems = [
            ...blockedIn(facts, choices.tickets !== undefined).map(({ text, todo }) => ({
              choice: null,
              text: todo === undefined ? text : `${text} ${todo}`,
            })),
            ...problemsOf(facts, choices),
          ];
          if (problems.length > 0) return { problems };
          const file = yield* asked(() => imagePicked(facts, choices));
          const all = [
            ...file.problems,
            ...(choices.image == null
              ? yield* asked(() => notUbuntus(facts, choices, archive))
              : []),
          ];
          return all.length > 0
            ? { problems: all }
            : (decidedOn(facts, file.choices, file.text) ?? null);
        }),
      );
      if (checked === null) return yield* stop("V3 Studio has no such project any more");
      if ("problems" in checked) {
        yield* T3.title("Set up a project");
        return { state: "refused" as const, problems: checked.problems };
      }
      const { settings } = checked;
      const { repo } = settings;
      yield* T3.title(`Set up ${repo}`);

      const answer = yield* ask(QUESTION, {
        kind: KIND,
        title: `Set up ${repo} for the workflows?`,
        choices: [
          { value: YES, description: "Do all of it once, exactly as written." },
          { value: "No", description: "Leave it; nothing changes." },
        ],
        // The warden takes the Yes only for exactly this, and nothing beside it.
        data: { settings: asJson(settings), body: cardBody(settings) },
        timeout: WAITS,
        label: { title: "Asking you to approve all of it" },
      });
      const declined = (text: string) => ({ state: "declined", text }) as const;
      if (Option.isNone(answer)) return declined("the question went without an answer.");
      if (answer.value.choice !== YES) return declined("you said no.");
      const { answeredBySession } = answer.value;
      if (typeof answeredBySession !== "string" || answeredBySession === "") {
        return declined("the Yes came from no app that you signed in to.");
      }

      const last = lastSetup(project);
      const before = yield* step(
        "keep",
        {
          returns: Schema.NullOr(LastSetup),
          label: { title: "Keeping what you chose", bookkeeping: true },
        },
        Effect.gen(function* () {
          const had = Option.getOrNull(yield* last.get);
          yield* last.set({ run: run.id, choices: checked.choices });
          return had?.run === run.id ? null : had;
        }),
      );
      const forget = (name: string, instead?: typeof LastSetup.Type) =>
        step(
          name,
          { returns: Schema.Void, label: { title: "Closing the setup", bookkeeping: true } },
          Effect.asVoid(
            last.update((now) =>
              Option.isSome(now) && now.value.run !== run.id ? now.value : instead,
            ),
          ),
        );

      const builds = (settings.packages ?? []).length > 0 || settings.image !== undefined;
      const built = builds ? yield* buildIt(run, settings, times) : done("");
      const server =
        built === undefined
          ? undefined
          : built.done
            ? yield* onServer(run, checked, times)
            : { came: notStarted("workspace") };
      if (built === undefined || server === undefined) {
        // A Yes that doesn't count leaves what the last one that did was for.
        yield* forget("forget", before ?? undefined);
        return declined(
          "your Yes has to come from a device that the server's owner has confirmed.",
        );
      }
      const came = new Map<PartName, Came>([
        ...(builds ? [["workspace", built] as const] : []),
        ["server", server.came],
      ]);
      if (!("gateApp" in server) || server.gateApp === undefined) {
        // Without root's part nobody has read the Yes, so nothing else may change.
        for (const name of [
          "app",
          "commit",
          "files",
          "tickets",
          "settings",
          "rules",
          "ticket",
        ] as const) {
          if (name === "commit" && !checked.bare) continue;
          if (name === "tickets" && settings.tickets === undefined) continue;
          if (name === "ticket" && settings.firstTicket === null) continue;
          came.set(name, notStarted(built.done ? "server" : "workspace"));
        }
      } else {
        const app = yield* loopsApp(run, checked, times);
        came.set("app", app.came);
        yield* within(
          projectSetupTurns(project),
          { limit: 1 },
          theRest(loop, checked, server.gateApp, app.isIn, answer.value, came),
        );
      }
      const parts = Object.entries(PARTS).flatMap(([name, title]): ReadonlyArray<Part> => {
        const one = came.get(name as PartName);
        return one === undefined
          ? []
          : [
              {
                title,
                state: one.done ? "done" : "missing",
                ...one.note,
                ...(one.choice === undefined ? {} : { choice: one.choice }),
              },
            ];
      });
      const ready = parts.every(({ state }) => state === "done");
      if (ready) yield* forget("finish");
      return { state: ready ? ("ready" as const) : ("incomplete" as const), parts };
    }),
  );
