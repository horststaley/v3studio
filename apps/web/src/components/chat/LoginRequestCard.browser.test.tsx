import type { LoginRequestItem } from "@t3tools/client-runtime/login-request";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  type LoginFailureReason,
  type LoginList,
  type LoginRequestAnswerInput,
  LoginStoreError,
} from "@t3tools/contracts/login";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { loginEnvironment } from "../../state/logins";
import { serverEnvironment } from "../../state/server";
import { LoginRequestCard } from "./LoginRequestCard";
import { fillPendingSecretRequest } from "./SecretRequestCard";

const item = {
  id: TurnItemId.make("card-1"),
  threadId: ThreadId.make("thread-seeds"),
  type: "secret_request",
  label: "Seed shop",
  reason: "To order the seeds.",
  secretStatus: "pending",
  login: { name: "Seed shop", sites: ["seeds.example"], userName: "", needs: ["password"] },
} as unknown as LoginRequestItem;
const there = {
  id: 3,
  name: "Old seed shop",
  sites: ["seeds.example"],
  userName: "gardener@example.com",
  hasCode: false,
};

/** The card over a server that has `logins` and answers each save with `refuses`, or takes it. */
const open = async (
  options: {
    readonly logins?: LoginList["logins"];
    readonly refuses?: LoginFailureReason;
    readonly login?: Partial<LoginRequestItem["login"]>;
  } = {},
) => {
  const sent: Array<LoginRequestAnswerInput> = [];
  const told: string[] = [];
  const card = new AsyncDisposableStack();
  card
    .use(vi.spyOn(loginEnvironment, "list"))
    .mockReturnValue(
      Atom.make(AsyncResult.success({ store: "ready", logins: options.logins ?? [] })) as never,
    );
  card
    .use(vi.spyOn(loginEnvironment.answerRequest, "permissionAtom"))
    .mockReturnValue(Atom.make(true) as never);
  card.use(vi.spyOn(loginEnvironment.answerRequest, "run")).mockImplementation(((
    _registry: unknown,
    { input }: { readonly input: LoginRequestAnswerInput },
  ) =>
    Effect.suspend(() => {
      sent.push(input);
      return options.refuses === undefined
        ? Effect.succeed({ id: 5, name: "", sites: [], userName: "" })
        : Effect.fail(new LoginStoreError({ reason: options.refuses }));
    })) as never);
  const asked = { ...item, login: { ...item.login, ...options.login } };
  card.use(
    await render(
      <LoginRequestCard
        environmentId={EnvironmentId.make("env-garden")}
        item={asked}
        onBegun={() => told.push("begun")}
        onAnswered={() => told.push("answered")}
      />,
      { router: false },
    ),
  );
  return { card, sent, told };
};
const input = (label: string) =>
  [...document.querySelectorAll("label")].find((one) => one.textContent === label)!
    .control as HTMLInputElement;
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((one) => one.textContent === label)!;
const values = (login: LoginRequestAnswerInput["login"]) =>
  Object.fromEntries(
    Object.entries(login).map(([key, value]) => [
      key,
      Redacted.isRedacted(value) ? Redacted.value(value) : value,
    ]),
  );

it("saves what the owner made of it on their own press, and keeps no password on the page", async () => {
  const { card, sent } = await open();
  await using _card = card;
  expect(document.body.textContent).toContain("To order the seeds.");
  expect([input("Name").value, input("Sites").value]).toEqual(["Seed shop", "seeds.example"]);
  const password = input("Password or key");
  expect([password.type, password.autocomplete]).toEqual(["password", "current-password"]);
  await userEvent.fill(input("User name"), "gardener@example.com");
  await userEvent.click(button("Make a strong password"));
  const made = password.value;
  expect(made).toMatch(/^[a-zA-Z2-9]{6}(-[a-zA-Z2-9]{6}){2}$/);
  // As a password manager's extension presses the button, or submits the form it filled.
  await act(() => button("Save login").click());
  await act(() => password.form!.requestSubmit());
  expect(sent).toEqual([]);
  await userEvent.click(button("Save login"));
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({ threadId: item.threadId, turnItemId: item.id, signIn: false });
  expect(values(sent[0]!.login)).toEqual({
    name: "Seed shop",
    sites: ["seeds.example"],
    userName: "gardener@example.com",
    password: made,
  });
  expect(password.value).toBe("");
});

it("says that the login is there, and replaces its password only by its own button", async () => {
  const { card, sent } = await open({ logins: [there] });
  await using _card = card;
  expect(document.body.textContent).not.toContain("already a login");
  await userEvent.fill(input("User name"), "Gardener@example.com");
  await userEvent.type(input("Password or key"), "made-up{Enter}");
  expect(document.body.textContent).toContain("There is already a login");
  expect([sent, button("Save login")]).toEqual([[], undefined]);
  await userEvent.click(button("Replace its password or key"));
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(values(sent[0]!.login)).toEqual({ replace: 3, password: "made-up" });
});

it("says when it is begun and when its answer is taken, and not that a refused one is", async () => {
  for (const refuses of [undefined, "full"] as const) {
    const { card, sent, told } = await open(refuses && { refuses });
    await using _card = card;
    expect(told).toEqual([]);
    await userEvent.fill(input("Password or key"), "made-up");
    expect(told).toEqual(["begun"]);
    await userEvent.click(button("Save login"));
    await vi.waitFor(() =>
      expect([sent.length, button("Save login").disabled]).toEqual([1, false]),
    );
    expect(told.includes("answered")).toBe(refuses === undefined);
  }
});

it("isn't begun by a Decline alone", async () => {
  const { card, told } = await open();
  await using _card = card;
  const decline = vi
    .spyOn(serverEnvironment.answerSecretRequest, "run")
    .mockReturnValue(Effect.void as never);
  card.use(decline);
  await userEvent.click(button("Decline"));
  await vi.waitFor(() => expect(told).toEqual(["answered"]));
  expect(decline).toHaveBeenCalledOnce();
});

it("takes a key pasted in the composer, while its own field is empty", async () => {
  const { card } = await open({ login: { needs: ["key"] } });
  await using _card = card;
  const paste = (key: string) =>
    act(() => fillPendingSecretRequest(EnvironmentId.make("env-garden"), item.threadId, key));
  expect(await paste("made-up")).toBe(true);
  const key = input("Password or key");
  expect([key.value, document.activeElement]).toEqual(["made-up", key]);
  expect(await paste("another")).toBe(false);
  expect(key.value).toBe("made-up");
});

it("keeps what was typed when this device isn't one that may save", async () => {
  const { card, sent } = await open({ refuses: "unconfirmed", login: { needs: ["key"] } });
  await using _card = card;
  const key = input("Password or key");
  expect([button("Make a strong password"), key.autocomplete]).toEqual([undefined, "off"]);
  await userEvent.type(key, "{Enter}");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Give a password or key");
  await userEvent.type(key, "made-up{Enter}");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "Only a device the server's owner confirmed",
    ),
  );
  expect([sent.length, key.value]).toEqual([1, "made-up"]);
});
