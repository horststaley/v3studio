import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Cause from "effect/Cause";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  WorkflowRequestError,
  type WorkflowQuestion,
  type WorkflowRun,
} from "@t3tools/contracts/workflow";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";

import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { WorkflowInbox } from "./WorkflowInbox";

const environmentId = EnvironmentId.make("laptop");
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();
const run = (runId: string, title: string): WorkflowRun => ({
  runId,
  workflow: "issue-triage",
  version: 1,
  title,
  status: "waiting",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: at(0),
  updatedAt: at(0),
  endedAt: null,
});
const question = (runId: string, minute: number): WorkflowQuestion => ({
  runId,
  name: "triage",
  request: { title: `${runId}: bug or intended?`, choices: ["Bug", "Intended"] },
  askedAt: at(minute),
  asking: `asking-${runId}`,
  thread: null,
});

const state = vi.hoisted(() => ({
  live: { query: "live" },
  snapshot: { workflows: [], runs: [], questions: [] } as {
    workflows: ReadonlyArray<unknown>;
    runs: ReadonlyArray<unknown>;
    questions: ReadonlyArray<unknown>;
  },
  /** Runs the list leaves out, as the server reads one on its own. */
  unlisted: {} as Record<string, { run: unknown; questions: ReadonlyArray<unknown> }>,
  /** Set when reading a run on its own fails other than with the server's answer. */
  lookupError: null as string | null,
  commands: [] as Array<unknown>,
  fail: null as string | null,
  references: {} as Record<string, ReadonlyArray<unknown>>,
  // What the live subscription says once an answer lands.
  onAnswer: null as (() => void) | null,
  // Holds the answer's reply until it settles, as on a slow connection.
  reply: null as Promise<void> | null,
}));
const canOperate = Atom.make(true);

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => state.live) as never,
      workflowRun: ((target: { readonly input: { readonly runId: string } }) =>
        target.input) as never,
      answerWorkflowQuestion: {
        ...actual.serverEnvironment.answerWorkflowQuestion,
        permissionAtom: () => canOperate,
      },
    },
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => {
    const answered = (data: unknown) => ({ data, error: null, isPending: false, refresh: vi.fn() });
    if (request === null) return answered(null);
    if (request === state.live) return answered(state.snapshot);
    const runId = (request as { runId?: string }).runId ?? "";
    if (state.snapshot.runs.some((listed) => (listed as { runId?: string }).runId === runId)) {
      return answered({ run: null, steps: [], references: state.references[runId] ?? [] });
    }
    // A run the list leaves out is read on its own; the server has no run a stale link names.
    const unlisted = state.unlisted[runId];
    if (unlisted !== undefined) {
      return answered({ ...unlisted, steps: [], references: state.references[runId] ?? [] });
    }
    const message = `Workflow run ${runId} was not found.`;
    return {
      data: null,
      error: state.lookupError ?? message,
      failure:
        state.lookupError === null ? new WorkflowRequestError({ message }) : new Error("offline"),
      isPending: false,
      refresh: vi.fn(),
    };
  }) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => (value: { readonly input: unknown }) => {
    state.commands.push(value.input);
    if (state.fail === null) state.onAnswer?.();
    const result =
      state.fail === null
        ? AsyncResult.success(undefined)
        : AsyncResult.failure(Cause.fail({ problem: state.fail }));
    return (state.reply ?? Promise.resolve()).then(() => result);
  }) as never,
}));
// Doubles for the Issues and Pull requests pages' own views: no tracker is read or written.
vi.mock("../issue/IssueDetailPanel", () => ({
  IssueDetailPanel: ({ reference }: { readonly reference: { scope: string; key: string } }) => (
    <div>
      <p>{`Issue view ${reference.scope}#${reference.key}`}</p>
      <button type="button">Close issue</button>
    </div>
  ),
}));
vi.mock("../pullRequest/PullRequestDetailPanel", () => ({
  PullRequestDetailPanel: ({
    reference,
  }: {
    readonly reference: { repository: string; number: number };
  }) => (
    <div>
      <p>{`Pull request view ${reference.repository}#${reference.number}`}</p>
      {/* The real view keeps its composer mounted as a non-modal popup. */}
      <div role="dialog" aria-label="Pull request composer" />
    </div>
  ),
}));
vi.mock("./WorkflowThreadPane", () => ({
  default: () => null,
  WorkflowThreadTabLabel: () => "Agent",
  useOpenThreadPage: () => vi.fn(),
}));
vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: (() => new Map()) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentLabel: ((id: EnvironmentId | null) =>
    id === environmentId ? "Laptop" : null) as never,
}));
// The run detail is the Runs view's own; here only where it shows and how it comes back matters.
vi.mock(import("./WorkflowRunFeed"), async (original) => ({
  ...(await original()),
  WorkflowRunFeed: (({
    node,
    onDecide,
    context,
    referencesAfter,
  }: {
    readonly node: { readonly run: { readonly title: string } };
    readonly onDecide?: () => void;
    readonly context?: React.ReactNode;
    readonly referencesAfter?: React.ReactNode;
  }) => (
    <div>
      {context}
      <p>{`Run detail ${node.run.title}`}</p>
      {referencesAfter}
      <button type="button" onClick={() => onDecide?.()}>
        Go to decision
      </button>
    </div>
  )) as never,
}));
vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { readonly text: string }) => <div>{text}</div>,
}));

async function desktop() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await browserPage.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => browserPage.viewport(width, height) };
}

const selectedRow = () => document.querySelector("[role=option][aria-selected=true]")?.textContent;

/** Fresh mock state for each test, before it sets its own. */
function setup() {
  state.unlisted = {};
  state.lookupError = null;
  state.commands = [];
  state.fail = null;
  state.references = {};
  state.onAnswer = null;
  state.reply = null;
}

describe("WorkflowInbox", () => {
  const inbox = (props: Partial<Parameters<typeof WorkflowInbox>[0]> = {}) => (
    <WorkflowInbox
      environmentId={environmentId}
      scope="all"
      selectedRunId={null}
      runOpen={false}
      onOpenRunDetail={vi.fn()}
      onCloseRunDetail={vi.fn()}
      onOpenRun={vi.fn()}
      shownTab={null}
      onOpenReference={vi.fn()}
      onCloseLinked={vi.fn()}
      onOpenThread={vi.fn()}
      onOpenDefinitions={vi.fn()}
      onSetUpProject={vi.fn()}
      {...props}
    />
  );

  it("answers only on confirm, stays put on failure, and stays on the run once answered", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash"), run("b", "#2 Slow")],
      questions: [question("a", 1), question("b", 2)],
    };
    state.fail = "This question is no longer open";
    await using screen = await render(inbox());
    await expect
      .element(screen.getByRole("heading", { name: "a: bug or intended?" }))
      .toBeVisible();

    // A number arms the choice; nothing is sent until Enter.
    await userEvent.keyboard("1");
    expect(state.commands).toEqual([]);
    await expect.element(screen.getByText("Answer Bug? Press", { exact: false })).toBeVisible();

    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByText("This question is no longer open", { exact: false }))
      .toBeVisible();
    expect(selectedRow()).toContain("#1 Crash");

    state.fail = null;
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByText("The run goes on without you.", { exact: false }))
      .toBeVisible();
    expect(selectedRow()).toContain("#1 Crash");
    expect(selectedRow()).toContain("Bug");
    expect(state.commands).toEqual([
      { runId: "a", name: "triage", asking: "asking-a", choice: "Bug" },
      { runId: "a", name: "triage", asking: "asking-a", choice: "Bug" },
    ]);
  });

  it("opens a dispatcher's chat from its row, and a background run once those are shown", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [
        { name: "keeper", version: 1, triggers: [], listed: "dispatcher" },
        { name: "wake", version: 1, triggers: [], listed: "background" },
      ],
      runs: [
        run("a", "Water the beans"),
        {
          ...run("k", "The garden's dispatcher"),
          workflow: "keeper",
          thread: { threadId: "chat", environmentId: null },
        },
        { ...run("w", "Wake at noon"), workflow: "wake" },
      ],
      questions: [],
    };
    const onOpenThread = vi.fn();
    const onOpenDefinitions = vi.fn();
    await using screen = await render(inbox({ onOpenThread, onOpenDefinitions }));
    await screen.getByRole("button", { name: "Edit workflow code" }).click();
    expect(onOpenDefinitions).toHaveBeenCalledOnce();
    await screen.getByRole("option", { name: /The garden's dispatcher/ }).click();
    expect(onOpenThread).toHaveBeenCalledWith("k", { threadId: "chat", environmentId: null });
    // Again it stays open; with another agent's thread in its place, the row brings it back.
    for (const [thread, calls] of [
      ["chat", 1],
      ["agent", 2],
    ] as const) {
      await screen.rerender(inbox({ onOpenThread, shownTab: { thread } }));
      await screen.getByRole("option", { name: /The garden's dispatcher/ }).click();
      expect(onOpenThread).toHaveBeenCalledTimes(calls);
    }
    // O goes on to the run under the chat.
    const onCloseLinked = vi.fn();
    await screen.rerender(inbox({ onOpenThread, onCloseLinked, shownTab: { thread: "chat" } }));
    await userEvent.keyboard("o");
    expect(onCloseLinked).toHaveBeenCalledOnce();
    await screen.rerender(inbox({ onOpenThread }));
    await expect.element(screen.getByRole("region", { name: "The run" })).toHaveFocus();

    expect(document.body.textContent).not.toContain("Wake at noon");
    await screen.getByRole("button", { name: "Show 1 background run" }).click();
    await screen.getByRole("option", { name: /Wake at noon/ }).click();
    await expect.element(screen.getByText("Run detail Wake at noon")).toBeVisible();
  });

  it("moves with J on a non-Latin layout unless a shortcut is configured on the key", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash"), run("b", "#2 Slow")],
      questions: [question("a", 1), question("b", 2)],
    };
    await using screen = await render(inbox({}));
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    const press = (key: string, code: string) => {
      const event = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true });
      (document.activeElement ?? document.body).dispatchEvent(event);
      return event.defaultPrevented;
    };

    // The J and K keys on a Russian layout.
    expect(press("о", "KeyJ")).toBe(true);
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();
    expect(press("л", "KeyK")).toBe(true);
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    // Caps Lock types another character, which is not the list's key.
    expect(press("О", "KeyJ")).toBe(false);

    const keybindings = compileResolvedKeybindingsConfig([{ key: "j", command: "thread.jump.1" }]);
    const get = appAtomRegistry.get.bind(appAtomRegistry);
    using _keybindings = vi
      .spyOn(appAtomRegistry, "get")
      .mockImplementation(((atom: Parameters<typeof get>[0]) =>
        atom === primaryServerKeybindingsAtom ? keybindings : get(atom)) as typeof get);
    expect(press("о", "KeyJ")).toBe(false);
    expect(selectedRow()).toContain("#1 Crash");
  });

  it("sends each question back with the advice shown under it", async () => {
    setup();
    await using _ = await desktop();
    const advised = (runId: string, minute: number, text: string): WorkflowQuestion => ({
      ...question(runId, minute),
      request: {
        title: `Merge ${runId}?`,
        choices: ["Merge", "Send it back"],
        choiceDetails: [{ value: "Send it back", requireReason: true }],
        data: { advice: { choice: "Send it back" } },
      },
      advice: { text, at: at(minute) },
    });
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash"), run("b", "#2 Slow")],
      questions: [advised("a", 1, "Name the days."), advised("b", 2, "Drop the chart.")],
    };
    await using screen = await render(inbox());
    const send = screen.getByRole("button", { name: "Send it back with this advice" });
    await expect.element(screen.getByText("Name the days.", { exact: false })).toBeVisible();
    await send.click();
    await screen.getByRole("option", { name: /#2 Slow/ }).click();
    await expect.element(screen.getByText("Drop the chart.", { exact: false })).toBeVisible();
    await send.click();
    await expect.poll(() => state.commands.length).toBe(2);
    const back = { name: "triage", choice: "Send it back" };
    expect(state.commands).toEqual([
      { ...back, runId: "a", asking: "asking-a", reason: "Name the days." },
      { ...back, runId: "b", asking: "asking-b", reason: "Drop the chart." },
    ]);
  });
});
