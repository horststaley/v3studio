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

const doneIn = (name) => [
  ["app", "The GitHub App", `The GitHub App may work in demo/${name.toLowerCase()}`],
  ["rules", "The branch's rules", "main takes a change only once its checks pass"],
  ["settings", "Its settings", "Its settings are in place, turned off"],
];
const finished = ([, title, text]) => ({ title, state: "done", text });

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
    yield* setupTags(project);
    yield* title(`Set up ${name}`);
    yield* did("check", {
      title: "Checking your choices",
      outcome: () => "Every choice fits",
    });
    if (kind === "asks") {
      const answer = yield* ask("setup", {
        kind: "project",
        title: `Set up ${name}?`,
        choices: [
          { value: "Set up", description: "Does what is written here, and nothing else." },
          { value: "No", description: "Changes nothing." },
        ],
        data: {
          body: [
            `V3 Studio will work on demo/${name.toLowerCase()} and merge into ${choices.base ?? "main"}.`,
            `- It may spend at most $${(choices.dailyUsdMicros ?? 20_000_000) / 1_000_000} a day.`,
            `- A change merges once these checks pass: ${(choices.checks ?? ["Lint", "Test"]).join(", ")}.`,
            `- Its agents work in the workspace “${choices.workspace ?? "Standard"}”.`,
            "- It stays off until you turn it on.",
          ].join("\n"),
        },
      });
      if (answer.value?.choice !== "Set up") return { state: "declined", text: "You said no." };
    }
    const [app, rules, settings] = doneIn(name);
    const part = ([id, titled, outcome]) =>
      did(id, { title: titled, group: "Setting up", outcome: () => outcome });
    if (kind === "half") {
      yield* part(app);
      yield* part(settings);
      return {
        state: "incomplete",
        parts: [
          finished(app),
          {
            title: rules[1],
            state: "missing",
            text: "main has no rule that a change must pass its checks.",
            todo: "Your GitHub plan has no such rules for a private repository. Make it public or change the plan, then go on.",
            url: "https://github.com/demo/attic/settings/rules",
          },
          finished(settings),
        ],
      };
    }
    yield* part(app);
    if (kind === "going") {
      yield* forever("rules", {
        title: "Waiting for an agent to finish before the service restarts",
        group: "Setting up",
      });
    }
    yield* part(rules);
    yield* part(settings);
    return { state: "ready", parts: [app, rules, settings].map(finished) };
  }),
);
