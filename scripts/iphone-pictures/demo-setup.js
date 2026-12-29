// Stand-ins for the two workflows that set a project up, whose answers "Set up a project" shows.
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
  },
  blocked: [],
  notYet: [{ text: "Nothing here checks it on a phone or a Mac." }],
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

const PARTS = [
  ["app", "GitHub access for the workflows", "Both GitHub Apps have access."],
  ["settings", "The workflows' settings", "It is there, turned off for now."],
  ["rules", "GitHub's branch rules", "The rules for main are set."],
];
const finished = ([, title, text]) => ({ title, state: "done", text });

const modelWords = ({ model, options = [] }) =>
  [model.split("/").at(-1), ...options.map(({ id, value }) => `${id} ${value}`)].join(", ");
const modelExactly = ({ instanceId, model, options = [] }) =>
  [`${model} on ${instanceId}`, ...options.map(({ id, value }) => `${id}=${value}`)].join(", ");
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
    `- Sites its agents may reach: ${choices.sites}`,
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
    "",
    "GitHub then lets nobody change that branch but the workflows, after the checks and your Yes, and you as the repository's administrator. If the workspace has a box for a project dispatcher, it gets 20 GiB of the server's disk. The project stays off until you turn it on.",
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
    yield* did("check", {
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
    const [app, settings, rules] = PARTS;
    const part = ([id, titled, outcome]) =>
      did(id, { title: titled, group: "Setting up", outcome: () => outcome });
    yield* part(app);
    if (kind === "going") {
      yield* forever("settings", {
        title: "Waiting until no agent is at work",
        group: "Setting up",
      });
    }
    yield* part(settings);
    if (kind === "half") {
      return {
        state: "incomplete",
        parts: [
          finished(app),
          finished(settings),
          {
            title: rules[1],
            state: "missing",
            text: "This server's sign-in to GitHub may not set rules for main.",
            todo: "Sign the server in as an administrator of the repository, or set the rules by hand. A private repository needs a paid GitHub plan for them.",
            url: "https://github.com/demo/attic/settings/rules",
          },
        ],
      };
    }
    yield* part(rules);
    return { state: "ready", parts: PARTS.map(finished) };
  }),
);
