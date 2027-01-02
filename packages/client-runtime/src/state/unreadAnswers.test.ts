import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
  OrchestrationV2UnreadAnswer,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it } from "vite-plus/test";

import { type EnvironmentThreadShell, presentThreadShell } from "./models.ts";
import { needsYouItems } from "./needsYou.ts";
import { v2ThreadId, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import * as ThreadShellUpdates from "./threadShellUpdates.ts";
import {
  answerMarkdown,
  askedText,
  createUnreadAnswerAtoms,
  unreadAnswerChat,
  unreadAnswers,
  writeBackDispatchMode,
} from "./unreadAnswers.ts";

const studio = EnvironmentId.make("env-studio");
const laptop = EnvironmentId.make("env-laptop");
const at = (time: string) => `2026-12-20T${time}:00.000Z`;

const answer = (
  time: string,
  overrides: Partial<OrchestrationV2UnreadAnswer> = {},
): OrchestrationV2UnreadAnswer => ({
  runId: RunId.make(`run-${time}`),
  itemId: TurnItemId.make(`item-${time}`),
  askItemId: null,
  text: `Answer of ${time}`,
  completedAt: at(time),
  earlier: [],
  ...overrides,
});

const source = (id: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  lastVisitedAt: DateTime.makeUnsafe(at("08:00")),
  ...overrides,
});

const chat = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
  environmentId = studio,
): EnvironmentThreadShell => presentThreadShell(environmentId, source(id, overrides));

const dispatcher = {
  environmentId: studio,
  runId: "run",
  workflow: "loop-dispatcher",
  step: "thread",
  role: "dispatcher",
} as const;

const texts = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  unreadAnswers(threads).map((row) => row.answer.text);

describe("the unread answers", () => {
  it("come from every server, one for a chat, the newest first", () => {
    const rows = unreadAnswers([
      chat("a", { unreadAnswer: answer("09:00", { earlier: [at("08:30")] }) }),
      chat("b", { unreadAnswer: answer("11:00") }, laptop),
      chat("c"),
      chat("d", { unreadAnswer: null }),
    ]);
    expect(
      rows.map((row) => [row.environmentId, row.thread.id, row.answer.earlier.length]),
    ).toEqual([
      [laptop, "b", 0],
      [studio, "a", 1],
    ]);
  });

  it("leave a chat that was read, or read in part, as its server says or a press just did", () => {
    const unread = source("a", { unreadAnswer: answer("09:00", { earlier: [at("08:30")] }) });
    const visited = (time: string) =>
      unreadAnswers([
        presentThreadShell(
          studio,
          ThreadShellUpdates.markRead({ visitedAt: at(time) })(unread, unread.updatedAt, false),
        ),
      ]).map((row) => row.answer.earlier.length);
    expect(visited("07:00")).toEqual([1]);
    expect(visited("08:30")).toEqual([0]);
    expect(visited("09:00")).toEqual([]);
  });

  it("wait for an agent that is still at work, but not for a dispatcher", () => {
    const unreadAnswer = answer("09:00");
    const subagent = { pendingBackgroundTasks: [{ taskId: "task", kind: "subagent" }] } as const;
    const server = { pendingBackgroundTasks: [{ taskId: "task", kind: "command" }] } as const;
    expect(texts([chat("a", { unreadAnswer, activityRunStatus: "running" })])).toEqual([]);
    expect(texts([chat("a", { unreadAnswer, ...subagent })])).toEqual([]);
    expect(texts([chat("a", { unreadAnswer, ...server })])).toEqual([unreadAnswer.text]);
    for (const work of [{ activityRunStatus: "running" } as const, subagent]) {
      expect(texts([chat("a", { unreadAnswer, workflowRun: dispatcher, ...work })])).toEqual([
        unreadAnswer.text,
      ]);
    }
  });

  it("go with a chat that is put away", () => {
    const unreadAnswer = answer("09:00");
    expect(
      texts([chat("a", { unreadAnswer, archivedAt: DateTime.makeUnsafe(at("10:00")) })]),
    ).toEqual([]);
    const now = DateTime.makeUnsafe(at("10:00"));
    const settled = ThreadShellUpdates.settle(source("a", { unreadAnswer }), now, true);
    expect(texts([presentThreadShell(studio, settled)])).toEqual([]);
  });

  it("are none of what waits, whose number and walk they leave alone", () => {
    const threads = [chat("a", { unreadAnswer: answer("09:00") })];
    expect(needsYouItems({ workflows: [], threads })).toEqual([]);
  });

  it("keep the list as it is while only another chat changes", () => {
    const registry = AtomRegistry.make();
    const read = chat("a", { unreadAnswer: answer("09:00") });
    const threadShellsAtom = Atom.make([read, chat("b")]);
    const { answersAtom } = createUnreadAnswerAtoms({ threadShellsAtom });
    const before = registry.get(answersAtom);
    registry.set(threadShellsAtom, [read, chat("b", { title: "Renamed" })]);
    expect(registry.get(answersAtom)).toBe(before);
  });
});

describe("one unread answer", () => {
  it("names its chat in its key, and another text names none", () => {
    const [row] = unreadAnswers([chat("a", { unreadAnswer: answer("09:00") })]);
    expect(unreadAnswerChat(row!.key)).toEqual({ environmentId: studio, threadId: "a" });
    for (const key of ["", "a", "null", "{}", "[1,2]", '["env-studio"]']) {
      expect(unreadAnswerChat(key)).toBe(null);
    }
  });

  it("is read from the message it names, with the ask in plain text", () => {
    const item = (type: "assistant_message" | "user_message", text: string) => ({
      item: { type, text, threadId: v2ThreadId } as unknown as OrchestrationV2TurnItem,
    });
    const said = item("assistant_message", "Two are **late**.");
    const asked = item("user_message", "  Look at [orders.md](docs/orders.md)\n");
    expect(answerMarkdown(said)).toBe("Two are **late**.");
    expect(askedText(asked)).toBe("Look at orders.md");
    // The chat holds them no longer, they aren't there yet, or are something else.
    for (const other of [{ item: null }, null, asked]) expect(answerMarkdown(other)).toBe(null);
    for (const other of [{ item: null }, null, said]) expect(askedText(other)).toBe("");
  });

  it("is written back to at once, or in the queue of an agent at work if the owner wants that", () => {
    const idle = chat("a");
    const working = chat("b", { activityRunStatus: "running" });
    expect(writeBackDispatchMode(idle, "queue")).toBe("auto");
    expect(writeBackDispatchMode(working, "steer")).toBe("auto");
    expect(writeBackDispatchMode(working, "queue")).toBe("queue");
  });
});
