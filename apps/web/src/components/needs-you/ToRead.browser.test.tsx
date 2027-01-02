import { RegistryContext } from "@effect/atom-react";
import type { NeedsYouItem } from "@t3tools/client-runtime/state/needs-you";
import { needsYouQuestionItem } from "@t3tools/client-runtime/state/needs-you";
import { type UnreadAnswer, unreadAnswers } from "@t3tools/client-runtime/state/unread-answers";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { needsYou, unreadAnswersAtom } from "../../state/needsYou";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { startComposerTurn, threadEnvironment } from "../../state/threads";
import { makeThreadFixture } from "../../test-fixtures";
import { SidebarProvider } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { NeedsYouPage } from "./NeedsYouPage";

const garden = EnvironmentId.make("garden");

const question = (title: string, minute: number) =>
  needsYouQuestionItem(garden, {
    runId: title,
    name: "ask",
    asking: "a1",
    request: { title, choices: ["Yes", "No"] },
    askedAt: `2026-12-20T09:0${minute}:00.000Z`,
    thread: null,
  });
const rain = question("Show the rain?", 1);
const beds = question("Name the beds?", 2);

function answer(title: string, minute: number, earlier = 0): UnreadAnswer {
  const thread = makeThreadFixture({
    id: ThreadId.make(`thread-${title}`),
    environmentId: garden,
    title,
  });
  const source = {
    ...thread.source,
    unreadAnswer: {
      runId: RunId.make(`run-${title}`),
      itemId: TurnItemId.make(`item-${title}-${minute}`),
      askItemId: TurnItemId.make(`ask-${title}`),
      text: `The start of ${title}`,
      completedAt: `2026-12-20T10:0${minute}:00.000Z`,
      earlier: Array.from({ length: earlier }, () => "2026-12-20T09:30:00.000Z"),
    },
  };
  return unreadAnswers([{ ...thread, source }])[0]!;
}
const roses = answer("Water the roses", 2, 2);
const gate = answer("Fix the gate", 1);

const text = (id: string) =>
  id.startsWith("ask-")
    ? { type: "user_message", text: `Please do ${id.slice(4)}` }
    : { type: "assistant_message", text: `All of **${id}** is done.` };

/** The page at `address`, on a server that answers as `refuses` says. */
async function open(options: {
  readonly width: number;
  readonly items?: ReadonlyArray<NeedsYouItem>;
  readonly answers?: ReadonlyArray<UnreadAnswer>;
  readonly read?: string;
  readonly refuses?: string;
  readonly offline?: boolean;
}) {
  await using stack = new AsyncDisposableStack();
  await page.viewport(options.width, 800);
  const session = Atom.make(
    AsyncResult.success({ authenticated: true, scopes: [AuthOrchestrationOperateScope] }),
  );
  const phase = Atom.make(options.offline ? "offline" : "connected");
  const shell = Atom.make("live");
  const spies = {
    shell: vi.spyOn(environmentShell, "statusAtom").mockReturnValue(shell as never),
    phase: vi
      .spyOn(environmentPresentations, "connectionPhaseAtom")
      .mockReturnValue(phase as never),
    session: vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(session as never),
    item: vi
      .spyOn(orchestrationEnvironment, "turnItem")
      .mockImplementation(
        ({ input }) => Atom.make(AsyncResult.success({ item: text(input.itemId) })) as never,
      ),
    read: vi.spyOn(threadEnvironment.markRead, "run").mockReturnValue(Effect.void as never),
    send: vi
      .spyOn(startComposerTurn, "run")
      .mockReturnValue(
        (options.refuses === undefined
          ? Effect.void
          : Effect.die(new Error(options.refuses))) as never,
      ),
  };
  for (const spy of Object.values(spies)) stack.use(spy);
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(needsYou.itemsAtom, options.items ?? []),
      Atom.initialValue(needsYou.unlistedAtom, 0),
      Atom.initialValue(unreadAnswersAtom, options.answers ?? [roses, gate]),
    ],
  });
  stack.defer(registry.mount(needsYou.itemsAtom));
  stack.defer(registry.mount(unreadAnswersAtom));
  const root = createRootRoute({ component: Outlet });
  const chat = createRoute({ getParentRoute: () => root, id: "_chat", component: Outlet });
  const key = (raw: unknown) => (typeof raw === "string" ? raw : undefined);
  const router = createRouter({
    routeTree: root.addChildren([
      chat.addChildren([
        createRoute({
          getParentRoute: () => chat,
          path: "needs-you",
          validateSearch: (raw: Record<string, unknown>) => ({
            item: key(raw.item),
            read: key(raw.read),
          }),
          component: NeedsYouPage,
        }),
        createRoute({
          getParentRoute: () => chat,
          path: "$environmentId/$threadId",
          component: () => <p>The chat</p>,
        }),
      ]),
    ]),
    history: createMemoryHistory({
      initialEntries: [
        options.read === undefined
          ? "/needs-you"
          : `/needs-you?read=${encodeURIComponent(JSON.stringify(options.read))}`,
      ],
    }),
    disableGlobalCatchBoundary: true,
  });
  const screen = stack.use(
    await render(
      <RegistryContext value={registry}>
        <SidebarProvider>
          <RouterProvider router={router as never} />
        </SidebarProvider>
      </RegistryContext>,
      { router: false },
    ),
  );
  const message = screen.getByRole("region", { name: "The open message" });
  const card = screen.getByRole("region", { name: "The open card" });
  const resources = stack.move();
  return {
    ...spies,
    screen,
    router,
    message,
    card,
    list: screen.getByRole("list", { name: "To read" }),
    row: (item: UnreadAnswer) =>
      screen.getByRole("button", { name: new RegExp(`The start of ${item.thread.title}`) }),
    button: (name: string) => message.getByRole("button", { name, exact: true }),
    field: message.getByRole("textbox", { name: "Write back" }),
    setAnswers: (answers: ReadonlyArray<UnreadAnswer>) =>
      act(() => registry.ensureNode(unreadAnswersAtom).setInitialValue(answers)),
    setShell: (status: "empty" | "live") => act(() => registry.set(shell, status)),
    marked: () => spies.read.mock.calls.map(([, { input }]) => input),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

const markOf = ({ thread, answer }: UnreadAnswer) => ({
  threadId: thread.id,
  visitedAt: answer.completedAt,
});

describe("To read on the web", () => {
  it.each([1200, 500])("lists answers and opens one whole, at %i wide", async (width) => {
    await using app = await open({ width });
    await expect.element(app.screen.getByText("Nothing waits for your answer.")).toBeVisible();
    await expect.element(app.list.getByText("and 2 more")).toBeVisible();
    expect(app.list.getByRole("listitem").elements()).toHaveLength(2);
    await app.row(roses).click();
    await expect.element(app.message.getByText("Please do Water the roses")).toBeVisible();
    await expect.element(app.message.getByText("item-Water the roses-2")).toBeVisible();
    await expect.element(app.message.getByText(/2 earlier answers/)).toBeVisible();
    expect(app.marked()).toEqual([]);
    await app.button("Done").click();
    expect(app.marked()).toEqual([markOf(roses)]);
    await expect.element(app.list).toBeVisible();
    expect(app.message.query()).toBeNull();
  });

  it("clears the list, and says why it can't", async () => {
    await using app = await open({ width: 1200 });
    using toast = vi.spyOn(toastManager, "add");
    app.read.mockReturnValue(Effect.die(new Error("The server is away.")) as never);
    await app.screen.getByRole("button", { name: "Mark all as read" }).click();
    expect(app.marked()).toEqual([markOf(roses), markOf(gate)]);
    await vi.waitFor(() =>
      expect(toast.mock.calls).toMatchObject([[{ description: "The server is away." }]]),
    );
  });

  it.each([1200, 500])("keeps an open message that goes elsewhere, at %i wide", async (width) => {
    await using app = await open({ width });
    await app.row(gate).click();
    await expect.element(app.field).toBeVisible();
    await app.setAnswers([answer("Fix the gate", 5, 1), roses]);
    await expect.element(app.message.getByText("item-Fix the gate-1")).toBeVisible();
    await app.setAnswers([]);
    await expect.element(app.message.getByText("item-Fix the gate-1")).toBeVisible();
    await app.button("Open the chat").click();
    await expect.element(app.screen.getByText("The chat")).toBeVisible();
  });

  it("says that a linked message was read", async () => {
    await using app = await open({ width: 500, answers: [], read: gate.key });
    // No one can tell before the server's chats are here.
    await app.setShell("empty");
    await expect.element(app.message.getByText("Loading…")).toBeVisible();
    await app.setShell("live");
    await expect
      .element(app.message.getByText(/This message was read, here or on another device/))
      .toBeVisible();
    await app.button("Open the chat").click();
    expect(app.router.state.location.pathname).toBe(`/garden/${gate.thread.id}`);
  });

  it("sends what is written back, then goes on", async () => {
    await using app = await open({ width: 500 });
    await app.row(gate).click();
    await expect.element(app.button("Send")).toBeDisabled();
    await app.field.fill("  Paint it green  ");
    await app.button("Send").click();
    await expect.element(app.list).toBeVisible();
    expect(app.send.mock.calls[0]![1]).toMatchObject({
      environmentId: garden,
      input: {
        threadId: gate.thread.id,
        message: { messageId: expect.any(String) as MessageId, text: "Paint it green" },
        runtimeMode: gate.thread.runtimeMode,
        dispatchMode: "auto",
      },
    });
    expect(app.marked()).toEqual([markOf(gate)]);
    await app.row(gate).click();
    await expect.element(app.field).toHaveValue("");
  });

  it("keeps the words that the server refuses, and says why", async () => {
    await using app = await open({ width: 500, refuses: "This chat was deleted." });
    await app.row(gate).click();
    await app.field.fill("Paint it green");
    await app.button("Send").click();
    await expect
      .element(app.message.getByRole("alert"))
      .toHaveTextContent("This chat was deleted.");
    await expect.element(app.field).toHaveValue("Paint it green");
    expect(app.marked()).toEqual([]);
  });

  it("sends nothing to a server that is offline", async () => {
    await using app = await open({ width: 500, offline: true });
    await app.row(gate).click();
    await app.field.fill("Paint it green");
    await expect.element(app.button("Send")).toBeDisabled();
    await expect.element(app.message.getByText(/Reconnecting to the environment/)).toBeVisible();
  });

  it("leaves the walk through what waits where it stands", async () => {
    await using app = await open({ width: 1200, items: [rain, beds] });
    await expect.element(app.card.getByText("1 of 2")).toBeVisible();
    await app.card.getByRole("button", { name: "Skip" }).click();
    await vi.waitFor(() => app.card.getByRole("heading", { name: "Name the beds?" }).element());
    await app.row(roses).click();
    await expect.element(app.field).toBeVisible();
    expect(app.card.query()).toBeNull();
    await app.button("Done").click();
    await expect.element(app.card.getByText("2 of 2")).toBeVisible();
    await app.row(roses).click();
    await expect.element(app.field).toBeVisible();
    await app.screen.getByRole("button", { name: /Show the rain/ }).click();
    await expect.element(app.card.getByRole("heading", { name: "Show the rain?" })).toBeVisible();
  });

  it("is missing while there is nothing to read", async () => {
    await using app = await open({ width: 1200, answers: [] });
    await expect.element(app.screen.getByText("Nothing needs you right now.")).toBeVisible();
    expect(app.screen.getByText("To read").query()).toBeNull();
  });
});
