import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { LoginStoreError, type LoginSummary } from "@t3tools/contracts/login";
import { SecretRequestError, SecretRequestFailureReason } from "@t3tools/contracts/secretRequest";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import { loginTabCard } from "@t3tools/shared/logins";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vite-plus/test";

import {
  LOGIN_REQUEST_CHOICE,
  loginRequestAnswer,
  loginRequestAsks,
  loginRequestDraft,
  type LoginRequestItem,
  loginRequestMatch,
  loginRequestProblem,
  loginRequestSignIn,
  loginRequestUse,
  loginUseQuestion,
  makePassword,
} from "./loginRequest.ts";

const item = {
  id: TurnItemId.make("card-1"),
  threadId: ThreadId.make("thread-1"),
  reason: "To order the seeds.",
  login: {
    name: "Seed shop",
    sites: ["seeds.example", "pay.example"],
    userName: "",
    needs: ["password"],
    signIn: { tab: "tab-1", site: "seeds.example" },
  },
} as unknown as LoginRequestItem;
const there: LoginSummary = {
  id: 3,
  name: "Old seed shop",
  sites: ["pay.example"],
  userName: "gardener@example.com",
  hasCode: false,
};
const draft = {
  ...loginRequestDraft(item.login),
  userName: " Gardener@example.com ",
  password: " Winter-Kettle ",
  setupKey: " JBSW Y3DP ",
};
const shown = (login: object) =>
  Object.fromEntries(
    Object.entries(login).map(([key, value]) => [
      key,
      Redacted.isRedacted(value) ? Redacted.value(value) : value,
    ]),
  );

describe("the card's answer", () => {
  it("starts from what the agent filled in, and sends what the owner made of it", () => {
    expect(draft.sites).toBe("seeds.example, pay.example");
    expect(loginRequestAsks(item.login)).toEqual({ isKey: false, setupKey: false });
    const { input } = loginRequestAnswer(item, { ...draft, name: "Seeds" }, "new", true);
    expect(input).toMatchObject({ threadId: "thread-1", turnItemId: "card-1", signIn: true });
    expect(shown(input!.login)).toEqual({
      name: "Seeds",
      sites: ["seeds.example", "pay.example"],
      userName: "Gardener@example.com",
      password: " Winter-Kettle ",
      setupKey: "JBSW Y3DP",
    });
    expect(JSON.stringify(input)).not.toMatch(/Winter|JBSW/);
  });

  it("finds the login that is there already, to replace it or save a second", () => {
    expect(loginRequestMatch(draft, [there])).toBe(there);
    expect(loginRequestMatch({ ...draft, userName: "" }, [there])).toBeUndefined();
    expect(loginRequestMatch({ ...draft, sites: "seeds.example" }, [there])).toBeUndefined();
    const replaced = loginRequestAnswer(item, { ...draft, setupKey: "" }, { replace: there });
    expect(shown(replaced.input!.login)).toEqual({ replace: 3, password: " Winter-Kettle " });
    expect(loginRequestAnswer(item, draft, "second").input!.login).toMatchObject({ second: true });
  });

  it("says what to put right, and repeats nothing that was typed", () => {
    for (const [patch, problem] of [
      [{ password: "" }, "invalid_password"],
      [{ name: " " }, "invalid_name"],
      [{ sites: "no/../site, *" }, "invalid_sites"],
    ] as const) {
      expect(loginRequestAnswer(item, { ...draft, ...patch }, "new").problem).toBe(problem);
    }
    expect(loginRequestProblem(new LoginStoreError({ reason: "exists" })).text).toContain(
      "already a login",
    );
    const gone = loginRequestProblem(new SecretRequestError({ reason: "agent_stopped" }));
    expect(gone.text).toContain("has stopped");
    // Said after a save and after a no, neither of which is a "secret" here.
    for (const reason of SecretRequestFailureReason.literals) {
      const { text } = loginRequestProblem(new SecretRequestError({ reason }));
      expect(text).not.toMatch(/secret|saved/i);
    }
    expect(loginRequestProblem(new Error("Winter-Kettle")).text).not.toContain("Winter");
  });
});

it("makes passwords of 20 signs that most sites take, each new", () => {
  const made = Array.from({ length: 200 }, () =>
    makePassword((count) => crypto.getRandomValues(new Uint8Array(count))),
  );
  expect(new Set(made).size).toBe(200);
  for (const password of made) {
    expect(password).toMatch(/^[a-zA-Z2-9]{6}-[a-zA-Z2-9]{6}-[a-zA-Z2-9]{6}$/);
    expect(password).toMatch(/[a-z]/);
    expect(password).toMatch(/[A-Z]/);
    expect(password).toMatch(/[2-9]/);
    expect(password).not.toMatch(/[lIO01]/);
  }
  // Bytes that would favour some signs are left out.
  const bytes = [255, 228, ...Array.from({ length: 40 }, (_, index) => (index * 23) % 228)];
  expect(makePassword(() => new Uint8Array(bytes))[0]).toBe("a");
});

describe("the sign-in signed with the same press", () => {
  const use = loginRequestUse(
    item,
    item.login.signIn!,
    { id: 5, name: "Seeds", sites: ["seeds.example"], userName: "gardener@example.com" },
    { thread: "Order *seeds*", project: "Garden" },
  );
  const question = (change: Partial<ReturnType<typeof loginTabCard>> = {}) => {
    const { question: name, title, body, choices } = { ...loginTabCard(use), ...change };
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
    } as WorkflowQuestion;
  };

  it("is offered only while its site is one that will be saved", () => {
    expect(loginRequestSignIn(item.login, ["seeds.example"])).toEqual(item.login.signIn);
    expect(loginRequestSignIn(item.login, ["pay.example"])).toBeUndefined();
  });

  it("is the whole card for that login, tab and thread, and nothing else", () => {
    expect(use).toMatchObject({
      login: 5,
      thread_title: "Order #seeds#",
      target: { tab: "tab-1" },
    });
    const open = question();
    const found = loginUseQuestion([question({ question: "root" }), open], use);
    expect(found).toMatchObject({ question: open, shown: { run: "run-1", asking: "asking-1" } });
    const { title, body, choices } = loginTabCard(use);
    for (const change of [
      { title: title.replace("seeds", "other") },
      { body: body.replace("login 5", "login 6") },
      { body: body.replace("tab-1", "tab-2") },
      { question: "root" },
      { choices: choices.slice(0, 2) },
      { choices: choices.map((choice) => ({ ...choice, description: "Every sign-in." })) },
    ]) {
      expect(loginUseQuestion([question(change)], use)).toBeNull();
    }
    // One the server doesn't mark as signed is no such card either.
    expect(loginUseQuestion([{ ...open, signed: undefined }], use)).toBeNull();
    expect(loginTabCard(use).choices[0]?.value).toBe(LOGIN_REQUEST_CHOICE);
  });
});
