/**
 * An agent's card that asks for a login. What is typed on it goes to `logins.answerRequest` alone,
 * which hands it to the server's store of logins; the card, the chat and the agent never have it.
 */
import type {
  LoginFailureReason,
  LoginRequest,
  LoginRequestAnswerInput,
  LoginSaved,
  LoginSummary,
} from "@t3tools/contracts/login";
import { LoginStoreError } from "@t3tools/contracts/login";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import { LOGIN_ONCE, loginsAlike, loginShown, loginTabCard } from "@t3tools/shared/logins";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { msg, mSource, type M } from "gt-i18n";

import { readSignedQuestion, type SignedQuestion } from "./signedAnswer.ts";
import { secretRequestFailureMessage, type SecretRequestItem } from "./secretRequest.ts";
import {
  type LoginDraft,
  loginDraft,
  type LoginProblem,
  loginProblem,
  loginSaveInput,
  typedLoginSites,
} from "./state/logins.ts";

export type LoginRequestItem = SecretRequestItem & { readonly login: LoginRequest };

/** The card's form is shown only where the login was asked for, while the agent still waits. */
export const isOpenLoginRequest = (
  item: SecretRequestItem,
  visibility: "local" | "inherited" | "synthetic",
): item is LoginRequestItem =>
  visibility === "local" && item.secretStatus === "pending" && item.login !== undefined;

/** What the agent filled in, for the owner to change. */
export const loginRequestDraft = ({ name, sites, userName }: LoginRequest): LoginDraft => ({
  ...loginDraft(null),
  name,
  sites: sites.join(", "),
  userName,
});

/** Which fields the card has, beside the name, sites and user name. */
export const loginRequestAsks = ({ needs }: LoginRequest) => ({
  /** An API key comes from its site: none is made here, and no password manager is asked. */
  isKey: needs.includes("key"),
  setupKey: needs.includes("setupKey"),
});

/** The login that is there already for a site and the user name, as they are typed now. */
export const loginRequestMatch = (
  draft: LoginDraft,
  logins: ReadonlyArray<LoginSummary>,
): LoginSummary | undefined =>
  loginsAlike(logins, { sites: typedLoginSites(draft.sites), userName: draft.userName })[0];

/** How a press saves: a new login, one more beside its like, or new values for that one. */
export type LoginRequestSave = "new" | "second" | { readonly replace: LoginSummary };

/** What the press sends, or the first field to put right. */
export function loginRequestAnswer(
  item: LoginRequestItem,
  draft: LoginDraft,
  save: LoginRequestSave,
  signIn = false,
):
  | { readonly input: LoginRequestAnswerInput; readonly problem?: undefined }
  | { readonly input?: undefined; readonly problem: LoginFailureReason } {
  const of = { threadId: item.threadId, turnItemId: item.id, signIn };
  if (draft.password === "") return { problem: "invalid_password" };
  const setupKey = draft.setupKey.trim();
  const values = {
    password: Redacted.make(draft.password),
    ...(setupKey === "" ? {} : { setupKey: Redacted.make(setupKey) }),
  };
  if (typeof save === "object")
    return { input: { ...of, login: { replace: save.replace.id, ...values } } };
  const checked = loginSaveInput(draft, null);
  if (checked.input === undefined) return { problem: checked.problem };
  const { name, sites, userName } = checked.input;
  const second = save === "second" ? { second: true as const } : {};
  return { input: { ...of, login: { name, sites, userName, ...values, ...second } } };
}

const isStoreError = Schema.is(LoginStoreError);
const isRequestError = Schema.is(SecretRequestError);

/**
 * True of a save and of a no alike, as the errors' own texts, which speak of a secret, are not.
 * After a save that the agent wasn't told of, the card finds the login and offers to replace it.
 */
const REQUEST_PROBLEMS: Partial<Record<SecretRequestError["reason"], string>> = {
  not_found: msg("This request no longer exists."),
  already_answered: msg("This request was already answered."),
  agent_stopped: msg("The agent that asked has stopped."),
  record_failed: msg("The agent couldn't be told your answer. Try again."),
};

/** What the card shows, and at which field, when the login wasn't saved. Never what was typed. */
export const loginRequestProblem = (failure: unknown, resolve: M = mSource): LoginProblem =>
  isStoreError(failure)
    ? loginProblem(failure, resolve)
    : {
        text: isRequestError(failure)
          ? (resolve(REQUEST_PROBLEMS[failure.reason]) ??
            secretRequestFailureMessage(null, resolve))
          : secretRequestFailureMessage(failure, resolve),
      };

/** The open tab the login could sign in on right away, while the sites typed still have its site. */
export const loginRequestSignIn = (
  { signIn }: LoginRequest,
  sites: ReadonlyArray<string>,
): LoginRequest["signIn"] =>
  signIn !== undefined && sites.includes(signIn.site) ? signIn : undefined;

// Without l, I, O, 0 and 1, which read alike where a password is copied by hand.
const SIGNS = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MADE_SIGNS = 18;

/**
 * A password for a new account, from this device's own random source: 20 signs with small and capital
 * letters, digits and two dashes, which most sites take. 18 of them are random, over 100 bits.
 */
export function makePassword(randomBytes: (count: number) => Uint8Array): string {
  for (;;) {
    let signs = "";
    while (signs.length < MADE_SIGNS) {
      for (const byte of randomBytes(MADE_SIGNS)) {
        // A byte past the last whole round would make the first signs likelier.
        if (byte < 256 - (256 % SIGNS.length) && signs.length < MADE_SIGNS) {
          signs += SIGNS.charAt(byte % SIGNS.length);
        }
      }
    }
    if (/[a-z]/.test(signs) && /[A-Z]/.test(signs) && /[2-9]/.test(signs)) {
      return (signs.match(/.{6}/g) ?? []).join("-");
    }
  }
}

/** The sign-in a press on "Save, and let it sign in once" says Yes to, in what the card showed. */
export const loginRequestUse = (
  item: LoginRequestItem,
  signIn: NonNullable<LoginRequest["signIn"]>,
  saved: LoginSaved,
  asker: { readonly thread: string; readonly project: string },
) => ({
  login: saved.id,
  name: loginShown(saved.name),
  user_name: saved.userName === "" ? "" : loginShown(saved.userName),
  site: signIn.site,
  reason: item.reason,
  thread: item.threadId,
  thread_title: loginShown(asker.thread),
  project: loginShown(asker.project),
  target: { tab: signIn.tab },
});
export type LoginRequestUse = ReturnType<typeof loginRequestUse>;

/** The choice a signature is for. */
export const LOGIN_REQUEST_CHOICE = LOGIN_ONCE;

/** The open question for that one sign-in, as a phone signs it. */
export function loginUseQuestion(questions: ReadonlyArray<WorkflowQuestion>, use: LoginRequestUse) {
  for (const question of questions) {
    const shown = readSignedQuestion(question);
    if (shown !== null && asksForLoginUse(shown, use)) return { question, shown };
  }
  return null;
}

/** Whether a question asks for that one sign-in, to the letter. Nothing else is signed unseen. */
function asksForLoginUse(question: SignedQuestion, use: LoginRequestUse): boolean {
  const card = loginTabCard(use);
  return (
    question.question === card.question &&
    question.title === card.title &&
    question.body === card.body &&
    question.choices.length === card.choices.length &&
    question.choices.every(
      ({ value, description }, index) =>
        value === card.choices[index]?.value && description === card.choices[index]?.description,
    )
  );
}
