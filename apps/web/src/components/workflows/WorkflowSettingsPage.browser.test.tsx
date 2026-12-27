import { createMemoryHistory } from "@tanstack/react-router";
import {
  ProjectId,
  type VcsListRefsResult,
  type WorkflowRunsUpdate,
  type WorkflowSettingsChoicesInput,
  WorkflowSettingsError,
  type WorkflowSettingsField,
  type WorkflowSettingsGroup,
  type WorkflowSettingsSaveInput,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The route loads its page lazily; importing it here keeps that out of the test's timeout.
import "~/components/workflows/WorkflowsPage";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  ENVIRONMENT_ID,
  type FakeDriver,
  installFakeEnvironment,
  PROJECT_ID,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const boxed = "claude_boxed";

const levels = (standard: string | null, ...ids: ReadonlyArray<string>) => ({
  optionDescriptors: [
    {
      id: "effort",
      label: "Reasoning",
      type: "select",
      options: ids.map((id) => ({
        id,
        label: `${id[0]!.toUpperCase()}${id.slice(1)}`,
        ...(id === standard ? { isDefault: true } : {}),
      })),
    },
  ],
});
const catalogModel = (slug: string, name: string, capabilities: object = {}) => ({
  slug,
  name,
  isCustom: false,
  capabilities,
});
const CLAUDE = [
  catalogModel("claude-opus-5-6", "Claude Opus 5.6", levels("medium", "low", "medium", "high")),
  catalogModel("claude-sonnet-5-6", "Claude Sonnet 5.6", levels("medium", "low", "medium", "high")),
];
const CUSTOM = [
  {
    slug: "demo/kimi",
    name: "Kimi K3.1 Pro",
    capabilities: levels("high", "low", "high", "max"),
  },
  { slug: "demo/glm", name: "GLM 5.3", capabilities: levels(null, "low", "high") },
  { slug: "demo/deepseek", name: "DeepSeek V4.1 Flash", capabilities: {} },
];
/** An agent the server says isn't signed in there, as when only its workflows' boxes are. */
const signedOutAgent = (
  instanceId: string,
  displayName: string,
  models: ReadonlyArray<object>,
) => ({
  instanceId,
  driver: "claudeAgent",
  displayName,
  enabled: true,
  installed: true,
  version: "2.1.357",
  status: "error",
  auth: { status: "unauthenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models,
});

const field = (
  key: string,
  kind: WorkflowSettingsField["kind"],
  title: string,
  rest: Partial<WorkflowSettingsField> = {},
): WorkflowSettingsField => ({ key, kind, title, optional: false, confirm: false, ...rest });
const chosen = (model: string, effort?: string) => ({
  instanceId: boxed,
  model,
  ...(effort === undefined ? {} : { options: [{ id: "effort", value: effort }] }),
});
const saved = {
  project: PROJECT_ID,
  repo: "demo/garden",
  base: "main",
  started: "In Progress",
  labels: ["loop"],
  planner: chosen("claude-sonnet-5-6", "high"),
  builder: chosen("demo/deepseek"),
  reviewers: [
    { name: "first", model: chosen("demo/kimi", "low") },
    { name: "second", model: chosen("demo/deepseek") },
  ],
  rounds: 3,
  merge: "squash",
  checks: ["types"],
  build: "4 hours",
  pictures: false,
  note: "Water at dawn",
};
const GROUP: WorkflowSettingsGroup = {
  declaration: {
    name: "loop",
    title: "The loop",
    entryNoun: "project",
    shared: [],
    fields: [
      field("project", "choice", "Project", { from: "projects" }),
      field("repo", "choice", "Repository", { from: "repos", project: "project" }),
      field("base", "choice", "Base branch", { from: "branches", project: "project" }),
      field("started", "choice", "Started state", { from: "tracker-states", project: "project" }),
      field("labels", "choices", "Labels", { from: "tracker-labels", project: "project" }),
      field("planner", "model", "Planner", { project: "project", models: ["claude-*"] }),
      field("builder", "model", "Builder", { models: ["claude-*"] }),
      field("odd", "model", "Odd one", { optional: true, empty: "Nobody", models: ["gone-*"] }),
      field("helper", "model", "Helper", { optional: true }),
      field("reviewers", "model-slots", "Reviewers", { min: 2, models: ["demo/*"] }),
      field("rounds", "number", "Rounds", { min: 1, max: 9 }),
      field("merge", "choice", "Merge method", {
        options: [
          { value: "squash", label: "Squash" },
          { value: "rebase", label: "Rebase" },
        ],
      }),
      field("checks", "choices", "Checks", {
        options: [
          { value: "types", label: "Types" },
          { value: "tests", label: "Tests" },
        ],
      }),
      field("build", "span", "Build time", { spans: ["1 hour", "4 hours"] }),
      field("pictures", "switch", "Pictures"),
      field("note", "text", "Note"),
    ],
  },
  version: 1,
  values: { shared: {}, entries: { garden: { on: true, values: saved } } },
  history: [],
  runsUnderWay: 0,
};

const refs = ["main", "spring"].map((name) => ({
  name,
  current: name === "main",
  isDefault: name === "main",
  worktreePath: null,
}));

// The app keeps its subscription from one test to the next, so the revision only ever goes up.
const live = new Set<Queue.Queue<WorkflowRunsUpdate>>();
let revision = 0;

/** The workflow settings page of the whole app, on a server that keeps what it saves. */
async function open() {
  let group = GROUP;
  let refusal: WorkflowSettingsError | null = null;
  const saves: Array<unknown> = [];
  const update = (): WorkflowRunsUpdate => ({
    workflows: [],
    runs: [],
    questions: [],
    definition: { revision, problem: null },
  });
  await using stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([], {
      extraProjects: [{ id: ProjectId.make("orchard"), title: "Orchard" }],
      providers: [
        signedOutAgent("claudeAgent", "Claude", CLAUDE),
        signedOutAgent(boxed, "Claude (boxed)", [
          ...CLAUDE,
          ...CUSTOM.map((model) => ({ ...model, isCustom: true })),
        ]),
      ],
      settings: {
        workflowsEnabled: true,
        providerInstances: {
          [boxed]: {
            driver: "claudeAgent",
            enabled: true,
            config: { customModels: CUSTOM },
          },
        },
        defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-6" },
        // With a favorite, a chat's picker opens on the favorites alone.
        favorites: [{ provider: boxed, model: "claude-opus-5-6" }],
      },
    }),
  );
  const choices = {
    repos: ["demo/garden", "demo/orchard"],
    "tracker-states": ["Todo", "In Progress", "Done"],
    "tracker-labels": ["loop", "beds"],
  };
  const handlers = {
    [WS_METHODS.workflowsSubscribe]: () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<WorkflowRunsUpdate>();
          yield* Queue.offer(queue, update());
          live.add(queue);
          return Stream.fromQueue(queue);
        }),
      ),
    [WS_METHODS.workflowSettingsGet]: () => Effect.sync(() => ({ groups: [group] })),
    [WS_METHODS.workflowSettingsChoices]: ({ from }: WorkflowSettingsChoicesInput) =>
      Effect.succeed({
        choices: choices[from].map((value) => ({ value, label: value })),
        problem: null,
      }),
    [WS_METHODS.vcsListRefs]: () =>
      Effect.succeed<VcsListRefsResult>({
        refs,
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: refs.length,
      }),
    [WS_METHODS.workflowSettingsSave]: ({ values }: WorkflowSettingsSaveInput) =>
      Effect.gen(function* () {
        if (refusal !== null) return yield* refusal;
        saves.push(values.entries.garden?.values);
        group = { ...group, version: group.version + 1, values };
        revision++;
        for (const queue of live) yield* Queue.offer(queue, update());
        return { version: group.version };
      }),
  };
  for (const [method, handler] of Object.entries(handlers)) {
    stack.use(answerRpc(method, handler as (input: never) => unknown));
  }
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const width = window.innerWidth;
  const height = window.innerHeight;
  await page.viewport(1280, 1400);
  stack.defer(() => page.viewport(width, height));
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [`/workflows?env=${ENVIRONMENT_ID}&settings=true&entry=garden`],
    }),
  );
  revision++;
  for (const queue of live) await Effect.runPromise(Queue.offer(queue, update()));
  await router.load();
  // AppRoot brings its own router.
  const screen = stack.use(await render(<AppRoot router={router} />, { router: false }));
  await expect.element(screen.getByRole("switch", { name: "Pictures" })).toBeEnabled();

  const option = (name: string | RegExp) =>
    page.getByRole("option", typeof name === "string" ? { name, exact: true } : { name });
  const mounted = stack.move();
  return {
    screen,
    option,
    saves,
    refuse: (error: WorkflowSettingsError) => {
      refusal = error;
    },
    /** Picks from the menu the control named `control` opens. */
    pick: async (control: string, name: string) => {
      await screen.getByRole("combobox", { name: control, exact: true }).click();
      await option(name).click();
      await expect.element(option(name)).not.toBeInTheDocument();
    },
    reviewer: (number: number) => screen.getByRole("group", { name: `Reviewer ${number}` }),
    /** Saves, and waits for the form to start again on what the server then holds. */
    save: async () => {
      await screen.getByRole("button", { name: /^Save \d/ }).click();
      await expect
        .element(screen.getByRole("button", { name: "Save", exact: true }))
        .toBeDisabled();
    },
    [Symbol.asyncDispose]: () => mounted.disposeAsync(),
  };
}
const signedOut = /The server says Claude \(boxed\) isn't signed in/;

it("offers every model of an installed agent the server says isn't signed in", async () => {
  await using form = await open();
  const { screen, option } = form;

  // The planner's saved Sonnet: the whole list of its own agent, not the favorites or Sonnet alone.
  await screen.getByRole("button", { name: /Sonnet 5\.6/ }).click();
  await expect.element(page.getByRole("listbox", { name: "Models" })).toBeInTheDocument();
  for (const name of [/Opus 5\.6/, /Sonnet 5\.6/]) {
    await expect.element(option(name)).toBeVisible();
  }
  await expect.element(page.getByText(signedOut)).toBeVisible();
  // Its role runs Claude's models alone.
  await expect.element(option(/Kimi/)).not.toBeInTheDocument();
  await expect.element(option(/Sonnet 5\.6/)).toHaveAttribute("aria-selected", "true");
  await option(/Opus 5\.6/).click();
  await expect.element(page.getByText(signedOut)).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /^(Claude )?Opus 5\.6/ })).toBeVisible();

  // A saved model the role can't run stays, marked, until another is picked.
  await expect
    .element(screen.getByText(/DeepSeek V4\.1 Flash can't run in this role/))
    .toBeVisible();
  await screen
    .getByRole("button", { name: /DeepSeek/ })
    .first()
    .click();
  await expect.element(option(/DeepSeek/)).toHaveTextContent(/Unavailable$/);
  await option(/Sonnet 5\.6/).click();
  await expect.element(screen.getByText(/can't run in this role/)).not.toBeInTheDocument();
  await expect
    .element(screen.getByText(/no model that can run in this role \(gone-\*\)/))
    .toBeVisible();

  // With none set, the field names the server's default and its list is not empty.
  await screen.getByRole("button", { name: /Server's default \(.*Opus 5\.6\)/ }).click();
  await expect.element(option(/Sonnet 5\.6/)).toBeVisible();
  await userEvent.keyboard("{Escape}");

  await form.save();
  expect(form.saves[0]).toMatchObject({
    planner: chosen("claude-opus-5-6"),
    builder: chosen("claude-sonnet-5-6"),
  });
  expect(form.saves[0]).not.toHaveProperty("helper");
});

it("sets up reviewers, with levels where the model has them, and keeps at least two", async () => {
  await using form = await open();
  const { screen, option, reviewer } = form;
  const level = (number: number) =>
    reviewer(number).getByRole("combobox", { name: "Reasoning", exact: true });

  await expect.element(level(1)).toHaveTextContent("Low");
  await expect.element(reviewer(2).getByText("This model has no reasoning levels")).toBeVisible();
  await expect
    .element(reviewer(1).getByRole("button", { name: "Remove reviewer 1" }))
    .toBeDisabled();
  await expect.element(screen.getByText(/At least 2 stay/)).toBeVisible();

  await level(1).click();
  for (const name of ["Low", "High", "Max"]) await expect.element(option(name)).toBeVisible();
  await option("Max").click();
  await expect.element(level(1)).toHaveTextContent("Max");

  await screen.getByRole("button", { name: "Add a reviewer" }).click();
  await reviewer(3).getByRole("button", { name: "Pick a model" }).click();
  await option(/Kimi/).click();
  // The level the model starts on, then one of a model that starts on none.
  await expect.element(level(3)).toHaveTextContent("High");
  await reviewer(3).getByRole("button", { name: /Kimi/ }).click();
  await option(/GLM/).click();
  await expect.element(level(3)).toHaveTextContent("Pick a level");
  await level(3).click();
  await option("Low").click();
  await reviewer(3).getByRole("switch").click();
  await reviewer(2).getByRole("button", { name: "Remove reviewer 2" }).click();
  await expect.element(reviewer(3)).not.toBeInTheDocument();
  await expect.element(reviewer(2).getByRole("button", { name: /GLM/ })).toBeVisible();

  await form.save();
  expect(form.saves[0]).toMatchObject({
    reviewers: [
      { name: "first", model: chosen("demo/kimi", "max") },
      { model: chosen("demo/glm", "low"), images: true },
    ],
  });
  await expect.element(level(1)).toHaveTextContent("Max");
  await expect.element(level(2)).toHaveTextContent("Low");
});

it("changes every other kind of field, saves it and shows what was saved", async () => {
  await using form = await open();
  const { screen, option, pick } = form;

  await pick("Repository", "demo/orchard");
  await pick("Started state", "Todo");
  await pick("Merge method", "Rebase");
  await pick("Build time", "Custom…");
  const amount = screen.container.querySelectorAll<HTMLElement>("[data-slot=number-field-input]");
  await page.elementLocator(amount[1]!).fill("3");
  await userEvent.keyboard("{Tab}");
  await pick("Unit", "days");
  await screen.getByRole("button", { name: "Increase" }).click();
  await screen.getByRole("switch", { name: "Pictures" }).click();
  await screen.getByRole("textbox", { name: "Note" }).fill("Water at dusk");

  await screen.getByLabelText("Base branch").click();
  await option("spring").click();
  for (const [title, name] of [
    ["Labels", "beds"],
    ["Checks", "Tests"],
  ] as const) {
    await screen.getByLabelText(title, { exact: true }).click();
    await option(name).click();
    await userEvent.keyboard("{Escape}");
    await expect.element(option(name)).not.toBeInTheDocument();
  }

  await form.save();
  const now = {
    ...saved,
    repo: "demo/orchard",
    base: "spring",
    started: "Todo",
    labels: ["loop", "beds"],
    rounds: 4,
    merge: "rebase",
    checks: ["types", "tests"],
    build: "3 days",
    pictures: true,
    note: "Water at dusk",
  };
  expect(form.saves).toEqual([now]);
  await expect.element(screen.getByLabelText("Base branch")).toHaveTextContent("spring");
  await expect.element(screen.getByLabelText("Labels")).toHaveTextContent("loop, beds");
  await expect.element(screen.getByRole("switch", { name: "Pictures" })).toBeChecked();
  await expect.element(screen.getByRole("textbox", { name: "Note" })).toHaveValue("Water at dusk");

  await pick("Project", "Orchard");
  await form.screen.getByRole("button", { name: "Discard" }).click();
  await expect
    .element(screen.getByRole("combobox", { name: "Project", exact: true }))
    .toHaveTextContent("render");
});

it("says why the server refused a save and keeps the edit", async () => {
  await using form = await open();
  const { screen } = form;
  const message = "Two reviewers run on the same model";
  form.refuse(
    new WorkflowSettingsError({
      message,
      problems: [{ entry: "garden", field: "reviewers", message }],
    }),
  );
  await screen.getByRole("switch", { name: "Pictures" }).click();
  await screen.getByRole("button", { name: /^Save 1/ }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent(message);
  await expect.element(screen.getByRole("switch", { name: "Pictures" })).toBeChecked();
  await expect.element(screen.getByRole("button", { name: /^Save 1/ })).toBeEnabled();
});
