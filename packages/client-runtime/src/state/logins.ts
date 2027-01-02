import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  LoginFailureReason,
  type LoginSaveInput,
  LoginStoreError,
  type LoginSummary,
  type LoginYes,
} from "@t3tools/contracts/login";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { loginSite, MAX_LOGIN_SITES } from "@t3tools/shared/logins";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import { toServerClock } from "../clock.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import * as Persistence from "../platform/persistence.ts";
import { formatExpiresInLabel, formatRelativeTimeSentence, lastUsedAgo } from "../relativeTime.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

/** The logins a server's store keeps for agents: names and sites, never a password or key. */
export function createLoginEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:logins:list",
    tag: WS_METHODS.loginsList,
    staleTimeMs: 0,
  });
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  return {
    list,
    save: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:logins:save",
      tag: WS_METHODS.loginsSave,
      scheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(list({ environmentId, input: {} }))),
    }),
    /** Saves the login an agent asked for on a card. */
    answerRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:logins:answer-request",
      tag: WS_METHODS.loginsAnswerRequest,
      scheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(list({ environmentId, input: {} }))),
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:logins:delete",
      tag: WS_METHODS.loginsDelete,
      scheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(list({ environmentId, input: {} }))),
    }),
    /** Ends every Yes that still lets an agent use a login. */
    endYeses: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:logins:end-yeses",
      tag: WS_METHODS.loginsEndYeses,
      scheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(list({ environmentId, input: {} }))),
    }),
    /** The store's encrypted file, to keep a copy of. */
    file: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:logins:file",
      tag: WS_METHODS.loginsFile,
      scheduler,
    }),
  };
}

/** What makes a store on a server that has none, run on it in a checkout of V3 Studio. */
export const LOGIN_STORE_INSTALL_COMMAND =
  "cargo build --release --locked --manifest-path loop/vault/Cargo.toml && sudo ./loop/vault/setup.sh $USER";
export const LOGIN_FILE_NAME = "v3studio-logins.age";

const FAILURES: Readonly<Record<LoginFailureReason, string | Msg>> = {
  unconfirmed: msg("Only a device the server's owner confirmed can change logins."),
  unchecked: msg("The login store could not check who is asking, so it changed nothing."),
  invalid_name: msg("Give the login a name of at most 100 characters."),
  invalid_sites: msg("Give 1 to 10 sites, such as example.com."),
  invalid_user_name: msg("The user name is too long, or has a character that can't be typed."),
  invalid_password: msg("Give a password or key of at most 4096 characters, on one line."),
  invalid_setup_key: msg(
    "That is no 2-factor setup key. Paste the key a site shows, or its otpauth:// link.",
  ),
  exists: msg("There is already a login for this site and user name."),
  not_found: msg("This login is no longer in the store."),
  full: msg("The login store is full. Delete a login first."),
  damaged: msg("The login store can't read its file. Put a downloaded copy back on the server."),
  not_saved: msg("The login store could not write its file, so it changed nothing."),
  unreachable: msg("The login store on this server can't be reached."),
  no_answer: msg("The login store did not answer. Look at the list before you try again."),
};

const isStoreError = Schema.is(LoginStoreError);
const isReason = Schema.is(LoginFailureReason);

export function loginFailureText(error: unknown, resolve: M = mSource): string | null {
  return isStoreError(error)
    ? resolve(FAILURES[error.reason])
    : errorDisplayMessage(error, resolve);
}

/** The form's fields as typed. A saved password or 2-factor key never comes back into it. */
export interface LoginDraft {
  readonly name: string;
  readonly sites: string;
  readonly userName: string;
  readonly password: string;
  readonly setupKey: string;
  /** Takes the saved 2-factor key away. */
  readonly removeCode: boolean;
}

export const loginDraft = (login: LoginSummary | null): LoginDraft => ({
  name: login?.name ?? "",
  sites: login?.sites.join(", ") ?? "",
  userName: login?.userName ?? "",
  password: "",
  setupKey: "",
  removeCode: false,
});

const typedSites = (sites: string) => sites.split(/[\s,]+/).filter((site) => site !== "");

/** The sites in the form's field, as the store keeps them, without what is no site. */
export const typedLoginSites = (sites: string): ReadonlyArray<string> =>
  [...new Set(typedSites(sites).map(loginSite))].filter((site) => site !== null);

/** What saving the form sends, or the first thing to put right. */
export function loginSaveInput(
  draft: LoginDraft,
  login: LoginSummary | null,
):
  | { readonly input: LoginSaveInput; readonly problem?: undefined }
  | { readonly input?: undefined; readonly problem: LoginFailureReason } {
  const name = draft.name.trim();
  if (name === "" || [...name].length > 100) return { problem: "invalid_name" };
  const sites = typedLoginSites(draft.sites);
  if (typedSites(draft.sites).some((site) => loginSite(site) === null) || sites.length === 0)
    return { problem: "invalid_sites" };
  if (sites.length > MAX_LOGIN_SITES) return { problem: "invalid_sites" };
  if (draft.password === "" && login === null) return { problem: "invalid_password" };
  const setupKey = draft.setupKey.trim();
  return {
    input: {
      ...(login === null ? {} : { id: login.id }),
      name,
      sites,
      userName: draft.userName.trim(),
      ...(draft.password === "" ? {} : { password: Redacted.make(draft.password) }),
      ...(setupKey !== ""
        ? { setupKey: Redacted.make(setupKey) }
        : draft.removeCode
          ? { setupKey: null }
          : {}),
    },
  };
}

export interface LoginProblem {
  /** The field to put right; absent when it is none of them. */
  readonly field?: keyof LoginDraft;
  readonly text: string;
}

const FIELD_OF: Partial<Record<LoginFailureReason, keyof LoginDraft>> = {
  invalid_name: "name",
  invalid_sites: "sites",
  invalid_user_name: "userName",
  invalid_password: "password",
  invalid_setup_key: "setupKey",
};

/** What the form shows, and where, for its own check's reason or for a failed save. */
export function loginProblem(failure: unknown, resolve: M = mSource): LoginProblem {
  const reason = isReason(failure) ? failure : isStoreError(failure) ? failure.reason : undefined;
  if (reason === undefined)
    return {
      text: errorDisplayMessage(failure, resolve) ?? resolve(msg("The login could not be saved.")),
    };
  const field = FIELD_OF[reason];
  return { ...(field === undefined ? {} : { field }), text: resolve(FAILURES[reason]) };
}

/** The line under a login's name: "ana@example.com · shop.example, pay.example". */
export const loginLine = (login: LoginSummary): string =>
  [login.userName, login.sites.join(", ")].filter((part) => part !== "").join(" · ");

/** The minute it is on the login store's server, whose clock its times are by. */
export const loginNow = (environmentId: EnvironmentId, nowMs: number): number =>
  Math.floor(toServerClock(environmentId, nowMs) / 60_000) * 60_000;

/** When a login was last used and for whom: "Last used 5m ago · Sort the orders · Garden". */
export const loginUseLine = (
  { at, thread, project }: NonNullable<LoginSummary["lastUse"]>,
  resolve: M,
  nowMs: number,
): string =>
  [formatRelativeTimeSentence(at, lastUsedAgo, resolve, nowMs), thread, project].join(" · ");

/** A Yes that still holds, for a row: which login where, then for whom and how long yet. */
export const loginYesRow = (
  { loginId, site, thread, project, until }: LoginYes,
  logins: ReadonlyArray<LoginSummary>,
  resolve: M,
  /** The start of a minute, so the row counts in whole ones. */
  nowMs: number,
) => ({
  label: [logins.find(({ id }) => id === loginId)?.name ?? "", site]
    .filter((part) => part !== "")
    .join(" · "),
  description: [
    thread,
    project,
    formatExpiresInLabel(
      DateTime.formatIso(DateTime.makeUnsafe(Math.ceil(Date.parse(until) / 60_000) * 60_000)),
      nowMs,
      resolve,
    ),
  ].join(" · "),
});
