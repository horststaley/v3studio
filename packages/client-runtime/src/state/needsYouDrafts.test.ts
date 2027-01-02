import { needsYouQuestionKey } from "./needsYou.ts";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  createNeedsYouDrafts,
  answerStarted,
  draftAfterAnswer,
  draftIsResolved,
  draftWords,
} from "./needsYouDrafts.ts";

const question = (runId: string, asking: string) => ({
  runId,
  name: "merge",
  request: { title: "Merge it?", choices: ["Merge", "Not yet"] },
  askedAt: "2026-12-20T09:00:00.000Z",
  asking,
  thread: null,
});

describe("a started answer in Needs you", () => {
  const rain = needsYouQuestionKey("env-garden", question("rain", "a1"));
  const beds = needsYouQuestionKey("env-garden", question("beds", "a1"));
  const draft = { kind: "reason", for: "Not yet", text: "Wait for spring" } as const;

  function drafts() {
    // Holds the registry's clean-up of values no card reads, until `closeCards`.
    const cleanUps: Array<() => void> = [];
    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        cleanUps.push(task);
        return () => {};
      },
    });
    const items = Atom.make([rain, beds].map((key) => ({ key, since: "1" }))).pipe(Atom.keepAlive);
    const whole = Atom.make(true).pipe(Atom.keepAlive);
    const { draftAtom, begunAtom, leaveAtom } = createNeedsYouDrafts({
      itemsAtom: items,
      listIsWhole: () => whole,
    });
    const closeCard = registry.mount(draftAtom(rain));
    registry.set(draftAtom(rain), draft);
    return {
      read: (key: string) => registry.get(draftAtom(key)),
      begun: (key: string) => registry.get(begunAtom(key)),
      answered: (key: string) => registry.set(draftAtom(key), null),
      leave: (key: string) => registry.set(leaveAtom, [key]),
      list: (keys: ReadonlyArray<string>, since = "1") =>
        registry.set(
          items,
          keys.map((key) => ({ key, since })),
        ),
      listIsWhole: (isWhole: boolean) => registry.set(whole, isWhole),
      closeCard: () => {
        closeCard();
        for (const cleanUp of cleanUps.splice(0)) cleanUp();
      },
    };
  }

  it("outlasts the card it was typed on, and stays while its question waits", () => {
    const { closeCard, list, read } = drafts();
    closeCard();
    expect(read(rain)).toEqual(draft);
    list([rain]);
    expect(read(rain)).toEqual(draft);
  });

  it("goes away once its question is answered, here or anywhere else", () => {
    const { closeCard, list, read } = drafts();
    closeCard();
    list([beds]);
    expect(read(rain)).toBeNull();
    // A thread's item comes back under the same key when the thread asks something new.
    list([beds, rain]);
    expect(read(rain)).toBeNull();
  });

  it("is still there to read once its card went away without an answer from here", () => {
    const { begun, closeCard, list, read } = drafts();
    closeCard();
    list([beds]);
    expect([read(rain), begun(rain), begun(beds)]).toEqual([null, draft, null]);
  });

  it("is still there to read when its request was answered before its card went away", () => {
    const { begun, leave, list, read } = drafts();
    leave(rain);
    list([beds]);
    expect([read(rain), begun(rain)]).toEqual([null, draft]);
  });

  it("isn't there to read on what its thread asks next, whether its card went away between or not", () => {
    for (const between of [[beds], [rain, beds]]) {
      const { begun, leave, list } = drafts();
      leave(rain);
      list(between);
      expect(begun(rain)).toEqual(draft);
      list([rain, beds], "2");
      list([beds], "2");
      expect(begun(rain)).toBeNull();
    }
  });

  it("leaves nothing to read once it was sent, also when its card went away first", () => {
    const { answered, begun, list } = drafts();
    list([beds]);
    answered(rain);
    expect(begun(rain)).toBeNull();
  });

  it("stays when the list loses its question only because the connection did", () => {
    const { closeCard, list, listIsWhole, read } = drafts();
    closeCard();
    listIsWhole(false);
    list([]);
    expect(read(rain)).toEqual(draft);
    // Connected again, and the question still waits.
    list([rain, beds]);
    listIsWhole(true);
    expect(read(rain)).toEqual(draft);
  });

  it("goes away on reconnecting when its question was answered meanwhile", () => {
    const { closeCard, list, listIsWhole, read } = drafts();
    closeCard();
    listIsWhole(false);
    list([beds]);
    listIsWhole(true);
    expect(read(rain)).toBeNull();
    list([beds, rain]);
    expect(read(rain)).toBeNull();
  });

  it("never shows on another question, or on the same one asked again", () => {
    const { list, read } = drafts();
    const again = needsYouQuestionKey("env-garden", question("rain", "a2"));
    list([rain, beds, again]);
    expect(read(beds)).toBeNull();
    expect(read(again)).toBeNull();
    expect(read(rain)).toEqual(draft);
  });

  it("is resolved once its thread waits on something else", () => {
    const answers = { kind: "answers", requestId: "r1", answers: {} } as const;
    expect(draftIsResolved(answers, ["r0", "r1"])).toBe(false);
    expect(draftIsResolved(answers, ["r2"])).toBe(true);
    expect(draftIsResolved(answers, [])).toBe(true);
    expect(draftIsResolved(null, [])).toBe(false);
  });

  it("stays when the answer to the thread's question before it is taken late", () => {
    const next = { kind: "answers", requestId: "r2", answers: {} } as const;
    expect(draftAfterAnswer(next, "r1")).toBe(next);
    expect(draftAfterAnswer(next, "r2")).toBeNull();
  });

  it("is started on a login's card, with nothing of what was typed there to show", () => {
    const login = { kind: "login" } as const;
    expect(answerStarted({ kind: "thread", request: "input" }, login)).toBe(true);
    expect(draftWords(login)).toBe("");
  });

  it("isn't started on a thread that now shows an approval", () => {
    const answers = { kind: "answers", requestId: "r1", answers: {} } as const;
    expect(answerStarted({ kind: "thread", request: "input" }, answers)).toBe(true);
    expect(answerStarted({ kind: "thread", request: "approval" }, answers)).toBe(false);
    expect(answerStarted({ kind: "question" }, draft)).toBe(true);
    expect(answerStarted({ kind: "question" }, null)).toBe(false);
  });
});
