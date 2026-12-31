// What a project's setup may be, by rules: the choices there are, what is wrong with some, what
// stands in the way of a setup, and what is picked with no model. No call to the world.
import type { ProjectSettings } from "./projectCard.ts";
import {
  cardProblems,
  DAILY,
  isFolder,
  isTicketList,
  listWords,
  MOST,
  OWN_LIST,
  sameList,
  showsAsWritten,
} from "./projectCard.ts";
import { BY_HAND, FIRST_CHECK, IMAGE_FILE } from "./projectFacts.ts";
import type {
  Choice,
  Choices,
  Facts,
  Image,
  Lists,
  Model,
  Note,
  Problem,
  Proposal,
  Repository,
  Server,
  TicketList,
  Tickets,
} from "./projectSchemas.ts";

const GUIDE = "https://github.com/horststaley/v3studio/blob/main/loop";
export const WORKSPACE_GUIDE = `${GUIDE}/boxes/README.md#the-config`;
const DAILY_USUAL = 20_000_000;

type Proposed = Proposal["choices"];
const byRules = <A>(value: A, why: string) => ({ value, why, by: "rules" as const });
const sorted = (texts: ReadonlyArray<string>) => [...texts].toSorted();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** A choice as two of them are compared: the order of checks and labels says nothing. */
const plain = (choice: Choice, value: unknown) => {
  if (choice === "checks" || choice === "labels" || choice === "packages")
    return sorted(value as ReadonlyArray<string>);
  if (choice === "tickets") {
    const { tracker, scope } = value as Tickets;
    return [tracker, scope.toLowerCase()];
  }
  const model = (one: Model) => [
    one.instanceId,
    one.model,
    (one.options ?? []).map(({ id, value }) => [id, value]).toSorted(),
  ];
  if (choice === "planner" || choice === "builder") return model(value as Model);
  return choice === "reviewers" ? (value as ReadonlyArray<Model>).map(model) : value;
};

/** Whether the project's settings have a choice, and as it is here. */
export const isHeld = (facts: Facts, choices: Choices, choice: Exclude<Choice, "firstTicket">) =>
  facts.held[choice] !== undefined &&
  same(plain(choice, facts.held[choice]), plain(choice, choices[choice]));

export const serverOf = (facts: Facts): Server | undefined =>
  "found" in facts.server ? facts.server.found : undefined;
export const githubOf = (facts: Facts): Repository | undefined =>
  "found" in facts.github ? facts.github.found : undefined;

/**
 * The lists that the project's tickets can live in; undefined where a setup can't choose one, also
 * as a card can't name the list it would leave.
 */
const ticketLists = ({ tickets }: Facts) => {
  if (tickets?.shown !== true) return undefined;
  if (tickets.bound && tickets.now !== null && !isTicketList(tickets.now)) return undefined;
  const lists = tickets.lists.filter(isTicketList);
  return lists.length > 0 ? lists : undefined;
};
/** The facts as they are once the tickets live in `list`: the labels and states are its own. */
const factsAt = (facts: Facts, tickets: Tickets | undefined): Facts => {
  const list = facts.tickets?.lists.find((one) => sameList(one, tickets));
  return facts.tickets === undefined || list === undefined
    ? facts
    : {
        ...facts,
        labels: list.labels,
        states: list.states,
        tickets: { ...facts.tickets, now: { tracker: list.tracker, scope: list.scope } },
      };
};

export const sameImage = (a: Image | null | undefined, b: Image | null | undefined) =>
  a?.path === b?.path && a?.commit === b?.commit;
/** The image files a workspace can be built from; undefined where there is none to choose. */
const imagesOf = ({ images, held }: Facts): Lists["images"] => {
  if (images === undefined) return undefined;
  const { commit, paths } = images;
  const newest = commit === null ? [] : paths.map((path) => ({ path, commit, inUse: false }));
  const all =
    held.image === undefined || newest.some((one) => sameImage(one, held.image))
      ? newest
      : [{ ...held.image, inUse: true }, ...newest];
  return all.length === 0 ? undefined : all;
};

/** What each choice may be. */
export const listsOf = (facts: Facts): Lists => {
  const server = serverOf(facts);
  const github = githubOf(facts);
  const images = imagesOf(facts);
  return {
    repos: facts.repos.values,
    branches: github?.branches ?? [],
    checks: sorted([
      ...new Set([...(github?.checks ?? []).map(({ name }) => name), ...(facts.held.checks ?? [])]),
    ]),
    models: facts.models,
    fewestReviewers: Math.max(2, server?.fewestReviewers ?? 2),
    dailyUsdMicros: DAILY,
    workspaces: server?.workspaces ?? [],
    sites: server?.sites ?? [],
    labels: facts.labels.values,
    states: facts.states.values,
    ...(images === undefined ? {} : { images }),
  };
};

/** Whether an app from before image files sent these choices for a project that has one: it stays. */
const keepsImage = ({ held }: Facts, image: Choices["image"], packages: Choices["packages"] = []) =>
  image === undefined && held.image !== undefined && packages.length === 0;

/**
 * All of a setup: the choices, and what code works out beside them. `text` is the image file's, without
 * which that is left out.
 */
export const settingsOf = (
  facts: Facts,
  {
    image,
    // The server keeps an image file until it is told of packages, if only of none.
    packages = image === null && facts.held.image !== undefined ? [] : undefined,
    tickets,
    ...choices
  }: Choices,
  text?: string,
): ProjectSettings => ({
  ...choices,
  ...(image == null || text === undefined ? {} : { image: { ...image, text } }),
  ...(tickets === undefined ? {} : { tickets }),
  // One that nobody picked a list for has none to leave: it only had its repository's issues.
  ...(tickets !== undefined &&
  facts.tickets?.bound === true &&
  facts.tickets.now !== null &&
  !sameList(facts.tickets.now, tickets)
    ? { from: facts.tickets.now }
    : {}),
  // An image file is in place of them.
  ...(packages === undefined || image != null || keepsImage(facts, image, packages)
    ? {}
    : { packages: sorted(packages) }),
  project: facts.project,
  name: facts.name,
  checkout: facts.root,
  worktrees: facts.worktrees ?? "",
  // One that is filed isn't filed again, so no card may say it is.
  firstTicket: facts.filed ? null : choices.firstTicket,
});

/** Where a choice that is set already is changed. */
const ON_THE_SERVER = new Set<Choice>([
  "dailyUsdMicros",
  "checks",
  "buildersChangeChecks",
  "workspace",
  "sites",
]);
const allows = (allowed: ReadonlyArray<string> | null, model: string) =>
  allowed === null ||
  allowed.some((one) => (one.endsWith("*") ? model.startsWith(one.slice(0, -1)) : model === one));

/** What is wrong with the choices, each with the choice it is about. */
export const problemsOf = (all: Facts, choices: Choices): ReadonlyArray<Problem> => {
  const facts = factsAt(all, choices.tickets);
  const lists = listsOf(facts);
  // What couldn't be read at all is said once, by `blockedIn`, and refutes no choice.
  const [github, server] = [githubOf(facts), serverOf(facts)];
  const found: Array<Problem> = [];
  const need = (right: boolean, choice: Choice, text: string) => {
    if (!right) found.push({ choice, text });
  };
  for (const [key, value] of Object.entries(facts.held)) {
    const choice = key as Choice;
    // What another setup may change.
    if (choice === "packages" || choice === "image") continue;
    // An app from before this choice doesn't send it, and then the tickets stay where they are.
    if (choice === "tickets" && choices.tickets === undefined) continue;
    if (value === undefined || same(plain(choice, value), plain(choice, choices[choice]))) continue;
    found.push({
      choice,
      text: `The project has another one already. A setup only adds, so change it ${
        choice === "tickets"
          ? "under Issue trackers in V3 Studio's settings"
          : ON_THE_SERVER.has(choice)
            ? "by hand on the server"
            : "in the workflows' settings"
      } first, or pick the one it has.`,
    });
  }
  need(
    unread(facts.repos) || lists.repos.includes(choices.repo),
    "repo",
    "The project's folder on this server has no remote for it.",
  );
  need(
    github === undefined || lists.branches.includes(choices.base),
    "base",
    "GitHub has no such branch.",
  );
  const known = choices.checks.filter((check) => lists.checks.includes(check));
  const first =
    choices.checks.includes(FIRST_CHECK) &&
    choices.buildersChangeChecks &&
    (choices.firstTicket !== null || facts.filed) &&
    lacksFirst(facts);
  need(
    github === undefined ||
      choices.checks.every((check) => known.includes(check) || (check === FIRST_CHECK && first)),
    "checks",
    `Pick checks that ran here. Only one named ${FIRST_CHECK} may be new, when the builders may change the checks and a first ticket adds it.`,
  );
  need(
    choices.firstTicket === null || facts.filed || github === undefined || lacksFirst(facts),
    "firstTicket",
    "The repository has checks already, so it needs no first ticket.",
  );
  for (const role of ["planner", "builder"] as const) {
    need(
      allows(lists.models[role].allowed, choices[role].model),
      role,
      `This server can't run ${choices[role].model} as the ${role}.`,
    );
  }
  for (const [at, { model }] of choices.reviewers.entries()) {
    need(
      allows(lists.models.reviewers.allowed, model),
      "reviewers",
      `This server can't run reviewer ${at + 1}'s model.`,
    );
  }
  need(
    choices.reviewers.length >= lists.fewestReviewers,
    "reviewers",
    `Pick at least ${lists.fewestReviewers} reviewers.`,
  );
  need(
    server === undefined || lists.workspaces.some(({ name }) => name === choices.workspace),
    "workspace",
    "This server has no such workspace.",
  );
  need(
    (choices.packages ?? []).length === 0 || server === undefined || server.packages !== undefined,
    "packages",
    "This server can't add tools to a workspace yet. Set BOX_USER in /etc/v3studio-update.conf, and run sudo loop/update/setup.sh once in its checkout.",
  );
  need(
    choices.image == null || server === undefined || facts.images !== undefined,
    "image",
    "This server can't build a workspace from an image file yet. Update it, and run sudo loop/update/setup.sh once in its checkout.",
  );
  need(
    choices.image !== undefined ||
      facts.held.image === undefined ||
      (choices.packages ?? []).length === 0,
    "packages",
    "The project's workspace is built from an image file now, which this app doesn't know of. Update the app to add tools instead.",
  );
  need(
    server === undefined || lists.sites.some(({ name }) => name === choices.sites),
    "sites",
    "This server has no such list of sites.",
  );
  if (choices.tickets !== undefined) {
    const lists = ticketLists(all);
    const picked = lists?.find((list) => sameList(list, choices.tickets));
    need(
      lists !== undefined,
      "tickets",
      "This server can't choose where a project's tickets live now. Look again in a moment. If it stays so, update the server.",
    );
    need(picked !== undefined, "tickets", "The project can't use that list of tickets.");
    need(
      picked === undefined || !unreadList(picked),
      "tickets",
      `The labels or states of that list can't be read. ${todoUnread(facts)}`,
    );
  }
  need(
    // The setup makes the labels that V3 Studio's own list lacks.
    choices.tickets?.tracker === OWN_LIST ||
      choices.labels.every((label) => has(facts.labels, label)),
    "labels",
    facts.labels.problem === null
      ? "The project's tracker has no such label."
      : "Not all of the tracker's labels could be read, and this isn't one of those read.",
  );
  need(has(facts.states, choices.done), "done", "The project's tracker has no such state.");
  need(
    choices.started === null || has(facts.states, choices.started),
    "started",
    "The project's tracker has no such state.",
  );
  const shown = cardProblems(settingsOf(all, choices)).map(({ choice, text }) => ({
    choice: Object.hasOwn(choices, choice) ? choice : null,
    text,
  }));
  // One word on each choice is enough: the first says the most.
  const said = [...found, ...shown];
  return said.filter(
    (one, at) => one.choice === null || said.findIndex((each) => each.choice === one.choice) === at,
  );
};

const accountOf = (repo: string) => repo.split("/")[0] ?? "";

/** Whether a list couldn't be read at all. One that is `typed` was read, and has nothing in it. */
export const unread = (list: Facts["labels"]) =>
  !list.typed && list.problem !== null && list.values.length === 0;
const unreadList = ({ labels, states }: Pick<Facts, "labels" | "states">) =>
  unread(labels) || unread(states);
/** A project that is set up can't pick another list, so what helps is reading the one it has. */
const todoUnread = ({ held }: Facts) =>
  held.tickets === undefined
    ? "If it has no ticket yet, add one there and look again, or pick another list."
    : "Check its connection under Issue trackers in V3 Studio's settings. If it has no ticket yet, add one there. Then look again.";
/** Whether the tracker has one of them, as far as can be told. */
const has = (list: Facts["labels"], name: string) =>
  list.typed || unread(list) || list.values.includes(name);
/** Whether the tracker has the states chosen for its tickets, as far as can be told. */
export const hasStates = (states: Facts["states"], { started, done }: Choices) =>
  [started, done].every((state) => state === null || has(states, state));

const UNNAMED = "Its checks on GitHub all have names that a card can't show.";
/** Whether the check that a first ticket adds is still to come. */
const lacksFirst = (facts: Facts) => {
  const ran = githubOf(facts)?.checks;
  if (ran === undefined) return false;
  return facts.held.checks === undefined
    ? ran.length === 0 && !unnamed(facts)
    : facts.held.checks.includes(FIRST_CHECK) && !ran.some(({ name }) => name === FIRST_CHECK);
};
/** Whether it has checks, and none that can be picked. */
const unnamed = (facts: Facts) => {
  const github = githubOf(facts);
  return (
    github !== undefined &&
    github.checks.length === 0 &&
    github.unshown > 0 &&
    facts.held.checks === undefined
  );
};

/**
 * What must be put right before a setup can start. One that picks where its tickets live goes by
 * that list alone, so nothing of the one they are in now is in its way.
 */
export const blockedIn = (
  facts: Facts,
  picksTickets: boolean = ticketLists(facts) !== undefined,
): ReadonlyArray<Note> => {
  const found: Array<Note> = [];
  const { repo } = facts;
  const stop = (stops: boolean, note: Note) => {
    if (stops) found.push(note);
  };
  if (facts.list !== null) found.push(facts.list);
  if ("problem" in facts.server) found.push(facts.server.problem);
  else {
    const { workspaces, sites, fewestReviewers, confirmed } = facts.server.found;
    stop(fewestReviewers === null || !confirmed, {
      text: "The server knows no device of yours that can say Yes to a merge or a setup.",
      todo: "Set merging up on the server first.",
      url: `${GUIDE}/warden/README.md#the-config`,
    });
    stop((fewestReviewers ?? 0) > MOST.reviewers, {
      text: `The server wants ${fewestReviewers} reviewers of each change, and a setup can have ${MOST.reviewers}.`,
      todo: "Lower that number in the warden's settings on the server, or set the project up by hand.",
      url: BY_HAND,
    });
    stop(workspaces.length === 0, {
      text: "The server has no workspace for agents.",
      todo: "Build one and name it in the server's settings for boxes.",
      url: WORKSPACE_GUIDE,
    });
    stop(sites.length === 0, {
      text: "The server has no list of sites that agents may reach.",
      todo: "Add one to the server's settings for boxes.",
      url: `${GUIDE}/boxes/README.md#the-proxys-config`,
    });
  }
  if (unread(facts.repos)) {
    stop(true, {
      text: "The remotes of the project's folder on this server couldn't be read.",
      todo: "Check that the folder is there and is a git repository. Then look again.",
    });
  } else if (repo === null && facts.repos.values.length > 0) {
    stop(true, {
      text: "The repository has a name on GitHub that a card can't show.",
      todo: "Rename it there to letters, digits, dots and dashes, and change the address of the clone's remote to that.",
    });
  } else if (repo === null) {
    stop(true, {
      text: "The project's folder on this server has no remote on GitHub.",
      todo: "Publish it there from the project's page. If it is there already, give its clone a remote at github.com.",
    });
  } else {
    if ("problem" in facts.github) found.push(facts.github.problem);
    else {
      const github = facts.github.found;
      stop(github.archived, {
        text: `${repo} is archived on GitHub, so nothing can change in it.`,
        todo: "Take it out of the archive first.",
        url: `https://github.com/${repo}/settings`,
      });
      stop(github.name !== repo, {
        text: showsAsWritten(github.name, 140)
          ? `GitHub calls the repository ${github.name} now.`
          : "The repository has another name on GitHub now, one that a card can't show.",
        todo: "Change the address of the clone's remote on the server to the new name.",
      });
      stop(github.branches.length === 0, {
        text: "Its branches on GitHub all have names that a card can't show.",
        todo: "Make one with a name of letters, digits, dots and dashes, or rename one to that.",
        url: `https://github.com/${repo}/branches`,
      });
      stop(unnamed(facts), {
        text: UNNAMED,
        todo: "Give one a name of letters, digits and spaces, in the file that defines it.",
        url: `https://github.com/${repo}/actions`,
      });
      stop(github.empty && facts.clone.commits, {
        text: "The project has commits on this server, and none on GitHub.",
        todo: "Push them there first, from the project's page.",
      });
    }
    if ("problem" in facts.app) {
      // An App isn't sent on to a repository's new name, so then the name is all there is to say.
      const renamed = (githubOf(facts)?.name ?? repo) !== repo;
      if (!renamed && facts.app.problem.text !== facts.list?.text) found.push(facts.app.problem);
    } else {
      const { account } = facts.app.found;
      stop(account !== accountOf(repo), {
        text: `The workflows can only work in repositories of ${account} on GitHub.`,
        todo: `Move the repository there, or install the workflows' GitHub App for ${accountOf(repo)} and change it in their settings on the server.`,
        url: `${GUIDE}/workflows/README.md#setting-it-up`,
      });
    }
    stop(facts.taken !== null, {
      text: `Another project here uses ${repo} already, and only one can.`,
      todo: "Pick that one, or take the repository out of its settings first.",
    });
  }
  stop(facts.ownBriefs, {
    text: "The project has instructions for its agents already that no setup wrote, and they stay.",
    todo: "Set by hand what it still lacks.",
    url: BY_HAND,
  });
  stop(!facts.clone.there, {
    text: "The project's folder on this server isn't a clone of its repository.",
    todo: "Clone it and add that folder as the project.",
  });
  stop(facts.worktrees === null || !isFolder(facts.worktrees) || !isFolder(facts.root), {
    text: "The project's folder on this server, or the one for its worktrees, has a name that a card can't show.",
    todo: "Move it to one with letters, digits, dots and dashes only.",
  });
  stop(facts.worktrees !== null && facts.root.startsWith(`${facts.worktrees}/`), {
    text: "The project's folder on this server lies in the folder of its own worktrees.",
    todo: "Move it out of there first.",
  });
  if (picksTickets) return found;
  if (unread(facts.labels)) {
    found.push({
      text: "Its tickets can't be read, so nothing could be picked up.",
      todo: "Connect the project to its ticket tracker in V3 Studio.",
    });
  } else {
    stop(unread(facts.states), {
      text: "The states its tickets can have can't be read.",
      todo: "If it has no ticket yet, add one, since the tracker names them only with a ticket. Then look again.",
    });
  }
  return found;
};

/** Said with the choice, since another list can be picked: the one proposed can't be read. */
export const unreadIn = (facts: Facts, tickets: Tickets | null | undefined): ReadonlyArray<Note> =>
  (ticketLists(facts) ?? [])
    .filter((list) => sameList(list, tickets) && unreadList(list))
    .map((list) => ({
      text: `The labels or states of ${listWords(list)} can't be read now.`,
      todo: todoUnread(facts),
      choice: "tickets",
    }));

/** What the project can't do yet once it is set up so. */
export const notYetIn = (
  facts: Facts,
  picked: { readonly base: string | null; readonly workspace: string | null },
): ReadonlyArray<Note> => {
  const github = githubOf(facts);
  const server = serverOf(facts);
  const workspace = server?.workspaces.find(({ name }) => name === picked.workspace);
  const rules = `https://github.com/${facts.repo}/settings/rules`;
  return [
    ...(github !== undefined && !github.admin
      ? [
          {
            text: "GitHub's branch rules can't be set from here: this server's sign-in isn't an administrator of the repository.",
            todo: "Let it be one, or set the rules there by hand after the setup.",
            url: rules,
          },
        ]
      : []),
    ...(github !== undefined && picked.base !== null && github.defaultBranch !== picked.base
      ? [
          {
            text: `Only ${picked.base} gets branch rules. Its agents could change ${
              showsAsWritten(github.defaultBranch) ? github.defaultBranch : "the default branch"
            } on GitHub.`,
            todo: "Add a rule for that branch there.",
            url: rules,
          },
        ]
      : []),
    ...(github !== undefined && github.unshown > 0 && github.checks.length > 0
      ? [
          {
            text: "Some of its checks have names that a card can't show, so no merge waits for them.",
            todo: "Give them names of letters, digits and spaces, in the files that define them.",
          },
        ]
      : []),
    ...(workspace !== undefined && !workspace.roles.includes("dispatcher")
      ? [{ text: `It can't have a dispatcher: ${workspace.name} has no box for one.` }]
      : workspace !== undefined && server?.homes === false
        ? [
            {
              text: "A dispatcher of it would keep no files from one run to the next: the server has no homes for them.",
            },
          ]
        : []),
    { text: "Nothing here checks it on a phone or a Mac." },
  ];
};

const firstTicket = (repo: string, empty: boolean) => ({
  title: `Add the ${FIRST_CHECK} check`,
  body: `${repo} needs a check named ${FIRST_CHECK} on GitHub, and nothing can merge until it passes.

Add a GitHub Actions workflow with one job named ${FIRST_CHECK}. It runs on every pull request, builds the project and runs its tests, and fails when either fails.
${
  empty
    ? "\nThe repository is empty but for its README. Until there is code, let the job check that the README is there.\n"
    : "\nIf the project has no tests yet, let the job build it, and say so in the pull request.\n"
}
Done when the check ${FIRST_CHECK} passes on this ticket's own pull request.`,
});

/** What every agent is told when no model could draft it. */
const instructionsFor = (repo: string, checks: ReadonlyArray<string>, first: boolean) =>
  [
    `This is ${repo}.`,
    "Before you change anything, read its README and its own instructions for agents, if it has some.",
    ...(first
      ? [`It has no checks on GitHub until the first ticket adds the one named ${FIRST_CHECK}.`]
      : checks.length === 0
        ? []
        : [
            `These checks on GitHub must pass before a merge: ${checks.join("; ")}. Run what they run before you push.`,
          ]),
  ].join("\n");

const usual = (values: ReadonlyArray<string>, first: ReadonlyArray<RegExp>) => {
  for (const pattern of first) {
    const found = values.find((value) => pattern.test(value) && showsAsWritten(value));
    if (found !== undefined) return found;
  }
  return null;
};

/** Where the rules have a project's tickets live: where somebody put them, else on V3 Studio's own. */
const rulesTickets = ({ tickets }: Facts) => {
  if (tickets === undefined) return byRules(null, "");
  if (tickets.bound) return byRules(tickets.now, "Its tickets live there already.");
  const own = tickets.lists.find(({ tracker, isNew }) => tracker === OWN_LIST && !isNew);
  return own === undefined
    ? byRules(tickets.now, "The project's own repository.")
    : byRules(
        { tracker: own.tracker, scope: own.scope },
        "V3 Studio's own list. The project had none of its own yet.",
      );
};

/**
 * What the rules pick, before what a model drafts and what was chosen before. `makes` when the setup
 * makes the labels that aren't there.
 */
const rulesPick = (facts: Facts, makes: boolean): Proposed => {
  const lists = listsOf(facts);
  const server = serverOf(facts);
  const github = githubOf(facts);
  const { repo } = facts;
  const why = "Nothing could be read to pick it from.";
  const base = github?.base ?? null;
  const there = base !== null && lists.branches.includes(base);

  const others = Object.entries(server?.dailyUsdMicros ?? {}).filter(
    ([id, micros]) =>
      id !== facts.project && micros >= DAILY.min && micros <= DAILY.max && micros % 10_000 === 0,
  );
  const lowest = others.map(([, micros]) => micros).toSorted((a, b) => a - b)[0];
  const daily = lowest ?? DAILY_USUAL;
  const dollars = `$${(daily / 1_000_000).toFixed(2).replace(/\.00$/, "")} a day`;

  const ran = github?.checks ?? [];
  const always = ran.filter(({ everywhere }) => everywhere);
  const actions = always.filter((check) => check.actions);
  const pick = (actions.length > 0 ? actions : always).map(({ name }) => name).slice(0, 20);
  const first = lacksFirst(facts);
  const checks = first ? [FIRST_CHECK] : pick;
  const many =
    github?.pulls === 1
      ? "the newest pull request"
      : `the ${github?.pulls ?? 0} newest pull requests`;

  const { planner, builder, reviewers } = facts.models;
  const models = "The model your other project uses for it.";
  const none = "No project here has one yet, so pick it yourself.";
  const known = (list: Lists["models"]["builder"]) =>
    list.known.find(({ model }) => allows(list.allowed, model));
  const builds = known(builder);
  const plans =
    known(planner) ?? (builds && allows(planner.allowed, builds.model) ? builds : undefined);
  const reviews = reviewers.known.filter(
    (one, at) =>
      allows(reviewers.allowed, one.model) &&
      reviewers.known.findIndex(({ model }) => model === one.model) === at,
  );
  const enough = reviews.length >= lists.fewestReviewers;

  const { values: labels } = facts.labels;
  const label = facts.labels.typed
    ? "loop"
    : (usual(labels, [/^loop$/i]) ??
      (makes ? ((labels.length === 1 ? usual(labels, [/./]) : null) ?? "loop") : null));
  const done = facts.states.typed
    ? "Done"
    : usual(facts.states.values, [/^done$/i, /^(?:completed|merged|closed)$/i]);
  const started = usual(facts.states.values, [
    /^in progress$/i,
    /^(?:started|doing|in development)$/i,
  ]);

  const listed = lists.sites.toSorted(
    (a, b) =>
      (server?.projects ?? []).filter(({ sites }) => sites === b.name).length -
      (server?.projects ?? []).filter(({ sites }) => sites === a.name).length,
  );
  const only = lists.workspaces.length === 1 ? lists.workspaces[0]?.name : undefined;
  return {
    repo: byRules(repo, repo === null ? why : "The project's repository on GitHub."),
    base: byRules(
      there ? base : null,
      github === undefined
        ? why
        : there
          ? github.defaultBranch === base
            ? "GitHub's default branch."
            : "The branch the project's settings name."
          : "GitHub's default branch has a name that can't be shown safely, so pick another.",
    ),
    dailyUsdMicros: byRules(
      daily,
      lowest === undefined
        ? `${dollars} is a usual start. You can change it later on the server.`
        : `${dollars}, as your other project has.`,
    ),
    checks:
      github === undefined
        ? byRules(null, why)
        : first
          ? byRules(checks, `It has no checks yet. The first ticket adds one named ${FIRST_CHECK}.`)
          : checks.length === 0
            ? byRules(
                null,
                unnamed(facts)
                  ? UNNAMED
                  : "None of its checks ran every time, so pick those that must pass.",
              )
            : byRules(
                checks,
                github.pulls === 0
                  ? `They ran on ${there ? base : "GitHub's default branch"}. Look whether they run on pull requests too.`
                  : `They ran on ${many}.`,
              ),
    buildersChangeChecks: byRules(
      first,
      first
        ? "A builder has to add the first check. You see each such change before you say Yes to it."
        : github === undefined
          ? "Builders shouldn't loosen a project's checks."
          : "It has checks already, and builders shouldn't loosen them.",
    ),
    planner: byRules(plans ?? null, plans === undefined ? none : models),
    builder: byRules(builds ?? null, builds === undefined ? none : models),
    reviewers: byRules(
      enough ? reviews.slice(0, Math.max(2, lists.fewestReviewers)) : null,
      enough
        ? "The models your other project uses for it, each a different one."
        : `Your other projects have too few to take over: pick at least ${lists.fewestReviewers}, each on a different model.`,
    ),
    workspace: byRules(
      only ?? null,
      only === undefined
        ? "No model could look which one fits, so pick it yourself."
        : "The only one on this server. No model could look whether it fits.",
    ),
    sites: byRules(
      listed[0]?.name ?? null,
      listed[0] === undefined ? why : "The list most of your projects use.",
    ),
    labels: byRules(
      label === null ? null : [label],
      label === null
        ? unread(facts.labels)
          ? why
          : facts.labels.problem === null
            ? "The tracker has no label named loop. Add one there, or pick another."
            : "Not all of the tracker's labels could be read, and none of those read is named loop."
        : makes && !labels.includes(label)
          ? "Only tickets with this label are worked on. The setup makes it."
          : "Only tickets with this label are worked on.",
    ),
    started: byRules(
      started,
      started === null
        ? unread(facts.states)
          ? why
          : "No state of the tracker is clearly the one for work that started, so a ticket stays where it is."
        : "The tracker's state for work that started.",
    ),
    done: byRules(
      done,
      done === null
        ? unread(facts.states)
          ? why
          : "No state of the tracker is clearly the one for finished work, so pick it yourself."
        : "The tracker's state for finished work.",
    ),
    instructions: byRules(
      repo === null ? null : instructionsFor(repo, checks, first),
      "No model could draft them, so these only say where to look.",
    ),
    firstTicket: byRules(
      first && repo !== null && !facts.filed ? firstTicket(repo, github?.empty === true) : null,
      facts.filed
        ? "It is filed already."
        : first
          ? "Without a check nothing can merge."
          : github === undefined
            ? why
            : "It has checks already, so it needs none.",
    ),
    ...(server?.packages === undefined
      ? {}
      : {
          packages: byRules(
            [],
            "What it needs couldn't be told from its files now, so add that yourself.",
          ),
        }),
    ...(imagesOf(facts) === undefined ? {} : { image: rulesImage(facts) }),
    ...(ticketLists(facts) === undefined ? {} : { tickets: rulesTickets(facts) }),
  };
};

/** The image file proposed: the one made for this. Any other is there to pick. */
const rulesImage = ({ images, held }: Facts) => {
  const commit = images?.commit ?? null;
  const newest = (path: string, why: string) =>
    commit === null || images?.paths.includes(path) !== true
      ? undefined
      : byRules({ path, commit }, why);
  return (
    (images?.changed === true && held.image !== undefined
      ? newest(
          held.image.path,
          "The file changed since the workspace was built from it. This builds it again.",
        )
      : undefined) ??
    newest(IMAGE_FILE, "The repository has this file for its workspace.") ??
    byRules(null, "The repository has image files, but none that is named for this.")
  );
};

export const LAST_TIME = "You chose this last time.";
const GONE = "What you chose last time isn't possible any more.";
export const HAS_ALREADY = "The project has this already.";
type OwnImage = NonNullable<Proposed["image"]>;
/** As a choice from before, but at the newest commit: what was wrong with the file may be right there. */
const imageFor = ({ images, held }: Facts, last: Choices["image"], own: OwnImage): OwnImage => {
  if (last === null) return byRules(null, LAST_TIME);
  const commit = images?.commit ?? null;
  const other = last === undefined || sameImage(last, held.image) ? undefined : last;
  if (other !== undefined && commit !== null && images?.paths.includes(other.path) === true) {
    return byRules({ path: other.path, commit }, LAST_TIME);
  }
  const now =
    held.image === undefined || images?.changed === true ? own : byRules(held.image, HAS_ALREADY);
  return other === undefined || commit === null ? now : { ...now, why: `${GONE} ${now.why}` };
};
const NONE_ADDED = "Nothing was added to its workspace yet.";

/**
 * All choices filled in: what the project's settings have, else what the last setup got its Yes
 * for, else what a model drafted, else what the rules pick.
 */
export const choicesFor = (
  facts: Facts,
  kept: Choices | undefined,
  drafted: Partial<Proposed>,
  makes = false,
): Proposed => {
  const gone = new Set(
    kept === undefined ? [] : problemsOf(facts, kept).map(({ choice }) => choice),
  );
  // What was chosen for another list of tickets says nothing of this one.
  const elsewhere =
    kept?.tickets !== undefined && !sameList(kept.tickets, facts.tickets?.now)
      ? new Set<Choice>(["labels", "started", "done"])
      : undefined;
  const fresh: Proposed = { ...rulesPick(facts, makes), ...drafted };
  return Object.fromEntries(
    Object.entries(fresh).map(([name, own]) => {
      const choice = name as Choice;
      if (choice === "firstTicket" && facts.filed) return [name, own];
      const held = choice === "firstTicket" ? undefined : facts.held[choice];
      const last = elsewhere?.has(choice) === true ? undefined : kept?.[choice];
      if (choice === "image") return [name, imageFor(facts, kept?.image, own as OwnImage)];
      // It may differ from what the project has, so what was asked for last counts first.
      if (choice === "packages" && last !== undefined && !gone.has(choice)) {
        return [name, byRules(last, LAST_TIME)];
      }
      if (held !== undefined) {
        if (choice === "packages" && facts.held.packages?.length === 0) {
          return [name, byRules(held, NONE_ADDED)];
        }
        const again = last !== undefined && same(plain(choice, held), plain(choice, last));
        return [name, byRules(held, again ? LAST_TIME : HAS_ALREADY)];
      }
      // One from before a choice was there, too.
      if (kept === undefined || last === undefined) return [name, own];
      return gone.has(choice)
        ? [name, { ...own, why: `${GONE} ${own.why}` }]
        : [name, byRules(last, LAST_TIME)];
    }),
  ) as Proposed;
};

/** Each list the tickets can live in, with the labels and states proposed for them there. */
export const ticketsFor = (
  facts: Facts,
  kept: Choices | undefined,
  proposed: Proposed["tickets"],
): ReadonlyArray<TicketList> | undefined => {
  const last =
    kept === undefined || facts.tickets?.now == null
      ? kept
      : { ...kept, tickets: kept.tickets ?? facts.tickets.now };
  // One that is set up keeps its list, since its settings name that one's labels and states.
  const { tickets: held } = facts.held;
  const lists = ticketLists(facts)?.filter((list) => held === undefined || sameList(list, held));
  return lists?.map(({ tracker, scope, isNew, labels, states }) => {
    const own = tracker === OWN_LIST;
    const picks = choicesFor(factsAt(facts, { tracker, scope }), last, {}, own);
    const listed = [...labels.values, ...(own ? ["loop"] : []), ...(picks.labels.value ?? [])];
    return {
      tracker,
      scope,
      isNew,
      labels: [...new Set(listed)],
      states: states.values,
      picks: {
        tickets:
          proposed !== undefined && sameList(proposed.value, { tracker, scope })
            ? proposed
            : byRules(
                { tracker, scope },
                `${listWords({ tracker, scope })}.${isNew ? " The setup makes it." : ""}`,
              ),
        labels: picks.labels,
        started: picks.started,
        done: picks.done,
      },
    };
  });
};
