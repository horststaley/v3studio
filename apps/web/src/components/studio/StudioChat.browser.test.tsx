import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  STUDIO_WORKFLOW,
  StudioError,
  StudioPage,
  type StudioChange,
  type StudioChanges,
} from "@t3tools/contracts/studio";
import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import { settingsPageHref } from "@t3tools/shared/settingsPageLinks";
import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { startDocumentTitle } from "~/appInit";
import { openCommandPalette } from "~/commandPaletteBus";
import { getRouter } from "~/router";
// Imported here so that their first transform isn't in a test's time.
import "~/components/ChatView";
import "~/components/settings/SettingsPanels";
import "~/components/workflows/WorkflowsPage";
import {
  answerRpc,
  CLAUDE_PROVIDER,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  liveAnswer,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The whole app runs; the socket is its only fake layer, and the app takes it from nowhere else.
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

const history = threadWithHistory("studio", 1, {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-4-6",
});
const [asked, answered] = history.items as [OrchestrationV2TurnItem, OrchestrationV2TurnItem];
const change: StudioChange = {
  id: "change-1",
  title: "Hide threads with certain tags",
  before: "Off",
  after: "On",
  changedAt: "2026-12-30T10:00:00.000Z",
  undone: null,
};
/** The chat after the owner asked for one change: the tool call that made it, then the answer. */
const chat: FakeThread = {
  ...history,
  title: "Studio",
  workflowRun: {
    environmentId: ENVIRONMENT_ID,
    runId: "run-studio",
    workflow: STUDIO_WORKFLOW,
    step: "chat",
    role: "studio",
  },
  items: [
    asked,
    {
      ...answered,
      id: "studio-change" as never,
      type: "dynamic_tool",
      toolName: "mcp__t3-code__t3_studio",
      input: { action: "change" },
      output: { structuredContent: { text: "Changed.", studioChangeId: change.id }, content: [] },
    } as OrchestrationV2TurnItem,
    {
      ...answered,
      ordinal: 2,
      text: `Done. The rest is on [the server's own page](${settingsPageHref({ environmentId: ENVIRONMENT_ID, page: "labs" })}), the prices on [Usage](${settingsPageHref({ environmentId: ENVIRONMENT_ID, page: "usage" })}), and the reviewers are in [Tailspin's settings](${settingsPageHref({ environmentId: ENVIRONMENT_ID, page: "workflows", project: "Tailspin" })}).`,
    } as OrchestrationV2TurnItem,
  ],
};
const workflow = { name: STUDIO_WORKFLOW, version: 1, triggers: [] };
const at = "2026-12-30T10:00:00.000Z";
const card: WorkflowRunsSnapshot = {
  workflows: [workflow],
  runs: [
    {
      runId: "run-card",
      workflow: "loop-studio-change",
      version: 1,
      title: "Change Tailspin's settings",
      status: "waiting",
      detail: null,
      result: null,
      pauses: 0,
      retired: false,
      resumesAt: null,
      parentRunId: null,
      parentStep: null,
      subject: {
        kind: "thread",
        key: chat.id,
        address: { threadId: chat.id },
        title: "",
        url: null,
      },
      startedAt: at,
      updatedAt: at,
      endedAt: null,
    } as WorkflowRunsSnapshot["runs"][number],
  ],
  questions: [
    {
      runId: "run-card",
      name: "change",
      request: {
        title: "Change Tailspin's settings?",
        data: { body: "Review rounds\n\n- Before: 2\n- After: 3" },
        choices: ["Yes", "No"],
      },
      askedAt: at,
      asking: "asking-1",
      thread: null,
    },
  ],
};

const workflows = liveAnswer<WorkflowRunsSnapshot>(card);
const changes = liveAnswer<StudioChanges>({ changes: [] });

/** A server with the chat in it, and what its rows and cards say. */
function server(snapshot: WorkflowRunsSnapshot) {
  workflows.set(snapshot);
  changes.set({ changes: [change] });
  const opened = vi.fn(() => Effect.succeed({ threadId: chat.id }));
  const undo = vi.fn(
    (_input: { readonly id: string }): Effect.Effect<void, StudioError> => Effect.void,
  );
  const held: Disposable[] = [
    installFakeEnvironment([chat], {
      providers: [CLAUDE_PROVIDER],
      settings: { workflowsEnabled: true },
    }),
    answerRpc(WS_METHODS.workflowsSubscribe, workflows.answer),
    answerRpc(WS_METHODS.studioChanges, changes.answer),
    answerRpc(WS_METHODS.studioOpen, opened),
    answerRpc(WS_METHODS.studioUndo, undo as never),
  ];
  return {
    opened,
    undo,
    /** As when this device or another one undid it: the server tells every device. */
    undone: (by: string) => changes.set({ changes: [{ ...change, undone: { at, by } }] }),
    [Symbol.dispose]: () => held.forEach((one) => one[Symbol.dispose]()),
  };
}
const only = (name: string): WorkflowRunsSnapshot => ({
  workflows: [{ ...workflow, name }],
  runs: [],
  questions: [],
});

it("opens from Settings, and shows a change with its Undo as the server has it", async () => {
  await page.viewport(1280, 800);
  using studio = server(only(STUDIO_WORKFLOW));
  await using app = await openApp("/settings/general");
  await page.getByRole("button", { name: "Studio", exact: true }).click();
  await vi.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${chat.id}`),
  );
  expect(studio.opened).toHaveBeenCalledOnce();

  const undo = page.getByRole("button", { name: `Undo the change of ${change.title}` });
  await expect.element(undo).toBeVisible();
  // Someone changed the setting since, so the server undoes nothing and says so.
  const why = "This setting was changed again since, so it stays as it is now.";
  studio.undo.mockReturnValueOnce(Effect.fail(new StudioError({ message: why })));
  await undo.click();
  await expect.element(page.getByText(why)).toBeVisible();
  expect(studio.undo.mock.lastCall?.[0]).toEqual({ id: change.id });

  // Another device undid it: this one's row follows, with nothing left to undo.
  studio.undone("Ada's iPhone");
  await expect.element(page.getByText("Undone from Ada's iPhone")).toBeVisible();
  await expect.element(undo).not.toBeInTheDocument();
  await expect.element(page.getByText(why)).not.toBeInTheDocument();
});

it("shows no project, and takes no files or commands", async () => {
  await page.viewport(1280, 800);
  using _studio = server(only(STUDIO_WORKFLOW));
  await using app = await openApp(`/${ENVIRONMENT_ID}/${chat.id}`);
  // The window's title starts with the chat's own.
  startDocumentTitle(app.router);
  await vi.waitFor(() => expect(document.title).toMatch(/^Studio - /));
  // Its row in the sidebar is named by its title alone.
  await expect.element(page.getByRole("button", { name: "Studio", exact: true })).toBeVisible();
  // So is the row that a search finds.
  const search = page.getByRole("combobox", { name: "Search threads" });
  await search.fill("Studio");
  await expect
    .element(page.getByRole("listbox", { name: "Thread search results" }).getByRole("option"))
    .toHaveAccessibleName("Studio");
  await search.fill("");
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveAttribute("aria-placeholder", "Ask about your settings");
  await expect.element(page.getByRole("button", { name: /attach/i })).not.toBeInTheDocument();
  await userEvent.click(editor);
  await userEvent.keyboard("/");
  await expect.element(editor).toHaveTextContent("/");
  await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();

  await userEvent.keyboard("{Backspace}");

  await page
    .getByRole("button", { name: /right panel/i })
    .first()
    .click();
  for (const name of [/^Files/, /^Terminal/]) {
    await expect.element(page.getByRole("button", { name }).first()).toBeDisabled();
  }
  // Nor does the search for files look in the folder that the server keeps the chat in.
  openCommandPalette({ query: "Go to file" });
  await page.getByRole("option", { name: /^Go to file/ }).click();
  await expect.element(page.getByText("Open a project to search its files.")).toBeVisible();
});

it("leads from an answer to the page of a setting", async () => {
  await page.viewport(1280, 800);
  using _studio = server(only(STUDIO_WORKFLOW));
  await using app = await openApp(`/${ENVIRONMENT_ID}/${chat.id}`);
  await page.getByRole("link", { name: "the server's own page" }).click();
  await vi.waitFor(() => {
    expect(app.router.state.location.pathname).toBe("/settings/labs");
    expect(app.router.state.location.search).toMatchObject({ machine: ENVIRONMENT_ID });
  });
  await app.router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: chat.id },
  });
  await page.getByRole("link", { name: "Usage", exact: true }).last().click();
  await vi.waitFor(() => {
    expect(app.router.state.location.pathname).toBe("/usage");
    expect(app.router.state.location.search).toMatchObject({ machine: ENVIRONMENT_ID });
  });
  const everyServer = page.getByRole("button", { name: "All environments" });
  await expect.element(everyServer).not.toBeInTheDocument();
  // The sidebar's way in names no server.
  await app.router.navigate({ to: "/usage" });
  await expect.element(everyServer).toBeVisible();
  await app.router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: chat.id },
  });
  await page.getByRole("link", { name: "Tailspin's settings" }).click();
  await vi.waitFor(() => {
    expect(app.router.state.location.pathname).toBe("/workflows");
    expect(app.router.state.location.search).toMatchObject({
      env: ENVIRONMENT_ID,
      settings: true,
      entry: "Tailspin",
    });
  });
});

it.each(StudioPage.literals)("has a page at the address an answer holds for %s", async (linked) => {
  using _studio = server(only(STUDIO_WORKFLOW));
  const href = settingsPageHref({ environmentId: ENVIRONMENT_ID, page: linked });
  const router = getRouter(createMemoryHistory({ initialEntries: [href] }));
  await router.load();
  const own = linked === "usage" || linked === "workflows";
  const path = own ? `/${linked}` : `/settings/${linked}`;
  expect(router.state.location.pathname).toBe(path);
  // An address that no page has would be read as a thread's.
  expect(router.state.matches.at(-1)?.routeId).toBe(`/_chat${path}`);
  expect(router.state.location.search).toMatchObject(
    linked === "workflows" ? { env: ENVIRONMENT_ID } : { machine: ENVIRONMENT_ID },
  );
});

it("opens a project's settings from the address an answer holds", async () => {
  using _studio = server(only(STUDIO_WORKFLOW));
  // The second server isn't connected, as any is while the app starts.
  for (const environmentId of [ENVIRONMENT_ID, EnvironmentId.make("environment-away")]) {
    await using app = await openApp(
      settingsPageHref({ environmentId, page: "workflows", project: "Tailspin" }),
    );
    expect(app.router.state.location.pathname).toBe("/workflows");
    expect(app.router.state.location.search).toMatchObject({
      env: environmentId,
      settings: true,
      entry: "Tailspin",
    });
  }
  // A blank project is none.
  const blank = getRouter(
    createMemoryHistory({
      initialEntries: [`/settings/workflows?machine=${ENVIRONMENT_ID}&entry=%20`],
    }),
  );
  await blank.load();
  expect(blank.state.location.search).toMatchObject({ env: ENVIRONMENT_ID, settings: true });
  expect(blank.state.location.search).not.toHaveProperty("entry");
});

it("opens from Workflows, with the card that waits for the owner", async () => {
  await page.viewport(1280, 800);
  using studio = server(card);
  await using app = await openApp("/workflows");
  // The sidebar's row of the chat has the same name.
  await page.getByRole("main").getByRole("button", { name: "Studio", exact: true }).click();
  await vi.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${chat.id}`),
  );
  expect(studio.opened).toHaveBeenCalledOnce();
  const cards = page.getByRole("region", { name: "Questions that wait for you" });
  await expect.element(cards.getByText("Change Tailspin's settings?")).toBeVisible();
  await expect.element(cards.getByText("Before: 2")).toBeVisible();
  await expect.element(cards.getByText("After: 3")).toBeVisible();
  await expect.element(cards.getByRole("button", { name: "Yes" })).toBeVisible();
});

it.each([
  { to: "/settings/labs", search: {} },
  // The same page, showing something else.
  { to: "/settings/general", search: { machine: ENVIRONMENT_ID } },
] as const)("leaves someone who went to $to while it opened there", async (elsewhere) => {
  await page.viewport(1280, 800);
  using studio = server(only(STUDIO_WORKFLOW));
  let ready = () => {};
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  studio.opened.mockReturnValueOnce(
    Effect.promise(() => started).pipe(Effect.as({ threadId: chat.id })),
  );
  await using app = await openApp("/settings/general");
  const button = page.getByRole("button", { name: "Studio", exact: true });
  await button.click();
  await vi.waitFor(() => expect(studio.opened).toHaveBeenCalledOnce());
  await expect.element(button).toBeDisabled();
  await app.router.navigate(elsewhere);
  ready();
  await expect.element(button).toBeEnabled();
  expect(app.router.state.location.pathname).toBe(elsewhere.to);
});

it("says why it couldn't be opened, and isn't there on a server without it", async () => {
  await page.viewport(1280, 800);
  {
    using studio = server(only(STUDIO_WORKFLOW));
    const why = "The Studio chat needs a Claude account on this server. Add one in Settings.";
    studio.opened.mockReturnValueOnce(Effect.fail(new StudioError({ message: why })) as never);
    await using app = await openApp("/settings/general");
    await page.getByRole("button", { name: "Studio", exact: true }).click();
    await expect.element(page.getByText(why)).toBeVisible();
    expect(app.router.state.location.pathname).toBe("/settings/general");
  }
  using _studio = server(only("loop-dispatch"));
  await using _app = await openApp("/settings/general");
  await expect.element(page.getByRole("button", { name: "Workflows", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Studio", exact: true }))
    .not.toBeInTheDocument();
});
