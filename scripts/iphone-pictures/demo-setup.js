// Stand-ins for the workflows that set a project up and find tools for it, whose answers "Set up a project" shows.
// They read and change nothing. demo-loop.ts puts them below demo-workflow.js, whose names they use.
/* global T3, Effect, Schema, workflow, ask, title, sleep, did, forever */

const BOXED = "claude_boxed";
const claude = (model) => ({
  instanceId: BOXED,
  model,
  options: [{ id: "effort", value: "high" }],
});
const KIMI = {
  instanceId: BOXED,
  model: "accounts/fireworks/models/kimi-k3p1-pro",
  options: [{ id: "effort", value: "high" }],
};
const DEEPSEEK = {
  instanceId: BOXED,
  model: "accounts/fireworks/models/deepseek-v4p1-flash-1214",
};
const picked = (value, why, by = "rules") => ({ value, why, by });

const own = (scope, isNew, labels, why, whyList) => ({
  tracker: "v3studio",
  scope,
  isNew,
  labels,
  states: ["Backlog", "Todo", "In Progress", "In Review", "Done", "Canceled"],
  picks: {
    tickets: picked(
      { tracker: "v3studio", scope },
      whyList ??
        `V3 Studio's own list, with numbers that start with ${scope}.${isNew ? " The setup makes it." : ""}`,
    ),
    labels: picked(["loop"], why),
    started: picked("In Progress", "The tracker's state for work that started."),
    done: picked("Done", "The tracker's state for finished work."),
  },
});
const LIST_WHY = "V3 Studio's own list. The project had none of its own yet.";
const LABEL_WHY = "Only tickets with this label are worked on.";
/** A prefix there is, new ones from the project's name, and GitHub, each with its own labels. */
const ticketLists = (name) => [
  own("DEMO", false, ["bug", "loop"], LABEL_WHY, LIST_WHY),
  own(name.slice(0, 4).toUpperCase(), true, ["loop"], `${LABEL_WHY} The setup makes it.`),
  own(name.toUpperCase(), true, ["loop"], `${LABEL_WHY} The setup makes it.`),
  own(name.slice(0, 3).toUpperCase(), true, ["loop"], `${LABEL_WHY} The setup makes it.`),
  {
    tracker: "github",
    scope: `demo/${name.toLowerCase()}`,
    isNew: false,
    labels: ["enhancement", "help wanted", "loop"],
    states: ["open", "closed"],
    picks: {
      tickets: picked(
        { tracker: "github", scope: `demo/${name.toLowerCase()}` },
        `GitHub's issues of demo/${name.toLowerCase()}.`,
      ),
      labels: picked(["loop"], LABEL_WHY),
      started: picked(
        null,
        "No state of the tracker is clearly the one for work that started, so a ticket stays where it is.",
      ),
      done: picked("closed", "The tracker's state for finished work."),
    },
  },
];

const COMMIT = "4c1d9e0b7a52f6830d2e4b19c7a8f05361be9d27";
/** An image file as long as real ones are wide. */
const IMAGE_TEXT = [
  "ARG BASE",
  "FROM $BASE AS compiler",
  "RUN unset HTTPS_PROXY HTTP_PROXY https_proxy http_proxy && curl -fsSL https://ftp.gnu.org/gnu/gcc/gcc-16.2.0/gcc-16.2.0.tar.xz | tar -xJ -C /tmp",
  "RUN cd /tmp/gcc-16.2.0 && ./contrib/download_prerequisites && ./configure --prefix=/opt/gcc-16 --enable-languages=c,c++ --disable-multilib && make -j8 && make install-strip",
  "",
  "FROM $BASE",
  "COPY --from=compiler /opt/gcc-16 /opt/gcc-16",
  "ENV PATH=/opt/gcc-16/bin:$PATH",
].join("\n");
/** The demo project Linux has an image file made for this, and the others one of another name. */
const imageFor = (name) => {
  const image = {
    path: name === "Linux" ? "loop/Containerfile" : "tools/Containerfile",
    commit: COMMIT,
  };
  return {
    choice:
      name === "Linux"
        ? picked(image, "The repository has this file for its workspace.")
        : picked(null, "The repository has image files, but none that is named for this."),
    list: [{ ...image, inUse: false }],
  };
};

const proposalFor = (project, name) => ({
  project,
  name: name.toLowerCase(),
  already: false,
  choices: {
    repo: picked(`demo/${name.toLowerCase()}`, "The project's repository on GitHub."),
    base: picked("main", "GitHub's default branch."),
    dailyUsdMicros: picked(20_000_000, "$20 a day, as your other project has."),
    checks: picked(["Lint", "Test"], "These two ran on each of the last ten pull requests."),
    buildersChangeChecks: picked(false, "The checks are there, so no builder has to touch them."),
    planner: picked(claude("claude-sonnet-5-6"), "As your other project has."),
    builder: picked(claude("claude-opus-5-6"), "As your other project has."),
    reviewers: picked([KIMI, DEEPSEEK], "As your other project has: two different models."),
    workspace: picked("Standard", "It has Node, which this project is built with.", "model"),
    sites: picked("Packages only", "Its builds fetch packages and nothing else.", "model"),
    labels: picked(["loop"], "Only tickets with this label are worked on."),
    started: picked("In Progress", "The state your tracker has for it."),
    done: picked("Done", "The state your tracker has for it."),
    instructions: picked(
      "A greenhouse planner in TypeScript. Build it with npm run build and test it with npm test.",
      "From its README and its build files.",
      "model",
    ),
    firstTicket: picked(null, "It has checks already, so none is needed."),
    packages: picked(
      ["graphviz", "libcairo2-dev"],
      "Its files need these, and the workspace Standard doesn't have them.",
      "model",
    ),
    image: imageFor(name).choice,
    tickets: picked({ tracker: "v3studio", scope: "DEMO" }, LIST_WHY),
  },
  lists: {
    repos: [`demo/${name.toLowerCase()}`],
    branches: ["main", "next"],
    checks: ["Lint", "Pictures", "Test"],
    models: {
      planner: { known: [], allowed: ["claude-*"] },
      builder: { known: [], allowed: ["claude-*"] },
      reviewers: { known: [KIMI, DEEPSEEK], allowed: null },
    },
    fewestReviewers: 2,
    dailyUsdMicros: { min: 1_000_000, max: 500_000_000 },
    workspaces: [
      { name: "Standard", roles: ["planner", "builder", "reviewers"] },
      { name: "With a browser", roles: ["builder"] },
    ],
    sites: [
      { name: "Nothing", opens: [] },
      { name: "Packages only", opens: ["registry.npmjs.org"] },
    ],
    labels: ["bug", "loop"],
    states: ["Todo", "In Progress", "Done"],
    packages: [
      { name: "graphviz", why: "Draws the plan of the beds.", by: "model" },
      { name: "libcairo2-dev", why: "Installed in .github/workflows/test.yml.", by: "rules" },
    ],
    images: imageFor(name).list,
    tickets: ticketLists(name),
  },
  blocked: [],
  notYet: [
    {
      text: "Its checks also get tools that can't be added here: plant-lint (npm).",
      todo: "Look whether the workspace has them. If not, its agents can't run what needs them.",
      choice: "packages",
    },
    { text: "Nothing here checks it on a phone or a Mac." },
  ],
});

const setupTags = (project) => T3.tags([`project:${project}`]);

export const setupProposal = workflow(
  "loop-project-proposal",
  {
    version: 1,
    title: "Look at a project",
    listed: "background",
    payload: Schema.Struct({ project: Schema.String }),
  },
  Effect.fn(function* ({ project }) {
    yield* setupTags(project);
    yield* title("Look at a project");
    yield* did("repository", {
      title: "Looking at the repository",
      outcome: () => "Found the repository and its checks",
    });
    yield* sleep("read", "3 seconds", {
      label: { title: "Reading what it says about itself" },
    });
    return proposalFor(project, "Greenhouse");
  }),
);

const TOOLS = [
  { name: "graphviz", summary: "rich set of graph drawing tools" },
  { name: "libcairo2-dev", summary: "Development files for the Cairo 2D graphics library" },
  { name: "librsvg2-bin", summary: "command-line utility to convert SVG files" },
  { name: "xvfb", summary: "Virtual Framebuffer 'fake' X server" },
];
export const toolSearch = workflow(
  "loop-package-search",
  {
    version: 1,
    title: "Find a tool for a project's workspace",
    listed: "background",
    payload: Schema.Struct({ query: Schema.String }),
  },
  Effect.fn(function* ({ query }) {
    const found = TOOLS.filter(({ name, summary }) =>
      `${name} ${summary}`.toLowerCase().includes(query.toLowerCase()),
    );
    yield* did("search", { title: "Looking in Ubuntu's list" }, { packages: found, more: false });
    return yield* T3.skip("A search, whose answer the setup page has read");
  }),
);

// The words of the real setup's steps and parts, in its order.
const PARTS = [
  {
    id: "workspace/1",
    step: "Building its workspace",
    outcome: "It is built, and it starts",
    title: "Its workspace",
    text: "It is built, and it has all that you picked.",
  },
  {
    id: "server",
    step: "Adding it to the server when it is idle",
    outcome: "The server has it in its settings",
    title: "The server's settings",
    text: "The server has it in its settings.",
  },
  {
    id: "app",
    step: "Letting the GitHub App in",
    outcome: "The App can work in the repository",
    title: "GitHub access for the workflows",
    text: "Both GitHub Apps have access.",
  },
  {
    id: "files",
    step: "Writing its folders and instructions",
    title: "Its folders and instructions",
    text: "Folders and instructions are in place.",
  },
  {
    id: "tickets",
    step: "Choosing where its tickets live",
    title: "Where its tickets live",
    text: "Its tickets live in V3 Studio's own list, with numbers that start with DEMO.",
  },
  {
    id: "settings",
    step: "Adding it to the settings, turned off",
    title: "The workflows' settings",
    text: "The settings are in place, turned off.",
  },
  {
    id: "rules",
    step: "Setting GitHub's branch rules",
    title: "GitHub's branch rules",
    text: "The rules for main are set.",
  },
];
const NO_RULES = {
  text: "This server's sign-in to GitHub may not set rules for main.",
  todo: "Sign the server in as an administrator of the repository, or set the rules by hand. A private repository needs a paid GitHub plan for them.",
  url: "https://github.com/demo/attic/settings/rules",
};

const modelWords = ({ model, options = [] }) =>
  [model.split("/").at(-1), ...options.map(({ id, value }) => `${id} ${value}`)].join(", ");
const modelExactly = ({ instanceId, model, options = [] }) =>
  [`${model} on ${instanceId}`, ...options.map(({ id, value }) => `${id}=${value}`)].join(", ");
const listWords = ({ tracker, scope }) =>
  tracker === "github"
    ? `GitHub's issues of ${scope}`
    : `V3 Studio's own list, with numbers that start with ${scope}`;
const block = (text) => ["```text", text, "```"];
const modelLines = (choices, words) => [
  `- Planner: ${words(choices.planner)}`,
  `- Builder: ${words(choices.builder)}`,
  ...choices.reviewers.map((model, at) => `- Reviewer ${at + 1}: ${words(model)}`),
];

/** The card in the words of the real one, `cardBody` in the workflows' own code. */
const cardFor = (project, name, choices) =>
  [
    `Set up ${choices.repo} for the workflows with exactly this:`,
    "",
    `- Finished changes merge into: ${choices.base}`,
    `- Its agents may spend each day: ${(choices.dailyUsdMicros / 1_000_000).toFixed(2)} US dollars`,
    ...choices.checks.map((check) => `- Must pass before a merge: ${check}`),
    choices.buildersChangeChecks
      ? "- Its builders may change the files that define the checks, so look at such a change before you say Yes to it"
      : "- Its builders may not change the files that define the checks",
    ...modelLines(choices, modelWords),
    `- Workspace: ${choices.workspace}`,
    ...(choices.image
      ? [
          `- Image file it is built from: ${choices.image.path}`,
          `- With the files of this commit: ${choices.image.commit}`,
        ]
      : [`- Ubuntu packages added to it: ${choices.packages.toSorted().join(", ") || "none"}`]),
    `- Sites its agents may reach: ${choices.sites}`,
    `- Its tickets live in: ${listWords(choices.tickets)}`,
    ...choices.labels.map((label) => `- Its tickets have the label: ${label}`),
    choices.started === null
      ? "- A ticket stays in its state when work starts"
      : `- A ticket moves when work starts to: ${choices.started}`,
    `- A ticket moves when it is merged to: ${choices.done}`,
    "",
    "What every agent is told about it:",
    "",
    ...block(choices.instructions),
    "",
    ...(choices.firstTicket === null
      ? ["This files no first ticket."]
      : [
          "The first ticket, filed at the end:",
          "",
          ...block(`${choices.firstTicket.title}\n\n${choices.firstTicket.body}`),
        ]),
    ...(choices.image
      ? [
          "",
          "What that image file says:",
          "",
          ...block(IMAGE_TEXT),
          "",
          "The server builds that workspace for this project alone, by running this file with the files of that commit. The build may use the internet. The file adds to the workspace: if it changes how a box starts, what V3 Studio tells its agents, or the settings of git and npm, it isn't used. When the workspace itself is a new one, the server builds this same file on it again. A later change to the file needs a new Yes.",
        ]
      : []),
    ...(choices.image || choices.packages.length === 0
      ? []
      : [
          "",
          "The server builds that workspace for this project alone, with exactly these packages and what they need, from Ubuntu's own archive.",
        ]),
    ...(choices.tickets.tracker === "github"
      ? []
      : [
          "",
          `If V3 Studio's own list has no numbers that start with ${choices.tickets.scope} yet, or lacks one of those labels, the setup adds them.`,
        ]),
    "",
    "GitHub then lets nobody change that branch but the workflows, after the checks and your Yes, and you as the repository's administrator. If the workspace has a box for a project dispatcher and the server keeps homes for them, it gets 20 GiB of the server's disk. The setup doesn't turn the project on. You do that in the workflows' settings.",
    "",
    "The exact names, for the record:",
    "",
    ...modelLines(choices, modelExactly),
    `- V3 Studio project: ${project}`,
    `- Its name in the settings: ${name}`,
    "- Its folder on the server, and the folder of its worktrees:",
    "",
    ...block(`/srv/demo/${name}\n/srv/demo/worktrees/${name}`),
  ].join("\n");

export const setup = workflow(
  "loop-project-setup",
  {
    version: 1,
    title: "Set up a project",
    payload: Schema.Struct({
      project: Schema.String,
      choices: Schema.Unknown,
      // The demo's own: how far the run goes by itself.
      demo: Schema.optional(Schema.Struct({ name: Schema.String, kind: Schema.String })),
    }),
    asks: { project: "Set up a project" },
    outcome: ({ state, parts = [] }) => {
      const missing = parts.filter((part) => part.state === "missing").length;
      return state === "declined"
        ? "Nothing was set up: you said no."
        : missing === 0
          ? "Set up."
          : "One thing is missing.";
    },
  },
  Effect.fn(function* ({ project, choices, demo = { name: "Greenhouse", kind: "asks" } }) {
    const { name, kind } = demo;
    const proposed = Object.entries(proposalFor(project, name).choices);
    const all = {
      ...Object.fromEntries(proposed.map(([key, { value }]) => [key, value])),
      ...choices,
    };
    yield* setupTags(project);
    yield* title(`Set up ${all.repo}`);
    yield* did("choices", {
      title: "Checking every choice",
      outcome: () => "Every choice fits",
    });
    if (kind === "asks") {
      const answer = yield* ask("setup", {
        kind: "project",
        title: `Set up ${all.repo} for the workflows?`,
        choices: [
          { value: "Set up", description: "Do all of it once, exactly as written." },
          { value: "No", description: "Leave it; nothing changes." },
        ],
        data: { body: cardFor(project, name.toLowerCase(), all) },
      });
      if (answer.value?.choice !== "Set up") return { state: "declined", text: "you said no." };
    }
    if (kind === "going") {
      yield* forever("server/1/wait", {
        title: "Waiting until no agent is at work",
        group: "Setting up",
      });
    }
    const parts = [];
    for (const { id, step, outcome, title: titled, text } of PARTS) {
      const missing = kind === "half" && id === "rules" ? NO_RULES : null;
      yield* did(id, {
        title: step,
        group: "Setting up",
        outcome: () => (missing ? "Missing: GitHub's branch rules" : (outcome ?? text)),
      });
      parts.push({ title: titled, state: missing ? "missing" : "done", text, ...missing });
    }
    yield* did("check", {
      title: "Reading it all back",
      group: "Setting up",
      outcome: () =>
        kind === "half" ? "What is set up is as you chose it" : "Everything is as you chose it",
    });
    return { state: kind === "half" ? "incomplete" : "ready", parts };
  }),
);
