import { loginRequestUse, type LoginRequestItem } from "@t3tools/client-runtime/login-request";
import type { WorkflowQuestion, WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import { loginTabCard } from "@t3tools/shared/logins";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { signLoginOnce } from "./signLoginOnce";

const use = loginRequestUse(
  { threadId: "thread-1", reason: "To order the seeds." } as LoginRequestItem,
  { tab: "tab-1", site: "seeds.example" },
  { id: 5, name: "Seeds", sites: ["seeds.example"], userName: "gardener@example.com" },
  { thread: "Order the seeds", project: "Garden" },
);
const question = (change: Partial<typeof use> = {}): WorkflowQuestion => {
  const { question: name, title, body, choices } = loginTabCard({ ...use, ...change });
  return {
    runId: "run-1",
    name,
    askedAt: "2027-01-02T10:00:00.000Z",
    asking: "asking-1",
    thread: null,
    signed: { server: "garden" },
    request: {
      title,
      choices: choices.map(({ value }) => value),
      choiceDetails: choices,
      data: { body },
    },
  };
};
const snapshot = (...questions: ReadonlyArray<WorkflowQuestion>) =>
  AsyncResult.success({ workflows: [], runs: [], questions } as WorkflowRunsSnapshot);

/** A phone whose key signs, or fails as `fails`, over a server's open questions. */
const phone = (...questions: ReadonlyArray<WorkflowQuestion>) => {
  const live = Atom.make(snapshot(...questions));
  const registry = AtomRegistry.make();
  const sign = vi.fn(async () => new Uint8Array(70));
  const send = vi.fn();
  return {
    sign,
    send,
    ask: (...now: ReadonlyArray<WorkflowQuestion>) => registry.set(live, snapshot(...now)),
    signOnce: () => signLoginOnce(use, { registry, live, sign, send }),
  };
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("signs the sign-in the card named once its question comes, and sends that Yes", async () => {
  const { ask, send, sign, signOnce } = phone();
  const done = signOnce();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(sign).not.toHaveBeenCalled();
  ask(question());
  expect(await done).toBe("send");
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      runId: "run-1",
      asking: "asking-1",
      signature: "00".repeat(70),
    }),
  );
  // Nobody listens any more, so a question that comes later is an ordinary one.
  ask(question(), question());
  expect(sign).toHaveBeenCalledOnce();
});

it("signs nothing for another sign-in, or for a question that comes too late", async () => {
  const unmarked = { ...question(), signed: undefined };
  const { ask, send, sign, signOnce } = phone(
    question({ login: 6 }),
    question({ site: "other.example" }),
    unmarked,
  );
  const done = signOnce();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await done).toBe("unasked");
  ask(question());
  await vi.advanceTimersByTimeAsync(1_000);
  expect([sign.mock.calls, send.mock.calls]).toEqual([[], []]);
});

it("leaves the question open when the phone doesn't sign", async () => {
  const { send, sign, signOnce } = phone(question());
  for (const [code, kind] of [
    ["ERR_YES_KEY_STOPPED", "stopped"],
    ["ERR_YES_KEY_GONE", "gone"],
  ] as const) {
    sign.mockRejectedValue(Object.assign(new Error("No."), { code }));
    expect(await signOnce()).toBe(kind);
  }
  expect(send).not.toHaveBeenCalled();
});
