/**
 * The logins agents may use, kept by `loop-vault`: a service of its own on the server, which holds
 * them encrypted. V3 Studio passes a new value on to it and never reads one back.
 */
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";

/** What the store tells about a login. It never tells the password or the 2-factor key. */
export const LoginSummary = Schema.Struct({
  id: PositiveInt,
  name: Schema.String,
  /** The sites it is for, each a host with an optional port. */
  sites: Schema.Array(Schema.String),
  /** Empty for an API key. */
  userName: Schema.String,
  /** Whether the store makes 2-factor codes for it. */
  hasCode: Schema.Boolean,
  /** The last time an agent used it: when, and from which thread of which project. */
  lastUse: Schema.optionalKey(
    Schema.Struct({ at: IsoDateTime, thread: Schema.String, project: Schema.String }),
  ),
});
export type LoginSummary = typeof LoginSummary.Type;

/** A Yes of the owner that still holds. */
export const LoginYes = Schema.Struct({
  loginId: PositiveInt,
  site: Schema.String,
  /** The titles of the thread it is for and of its project, as its card had them. */
  thread: Schema.String,
  project: Schema.String,
  until: IsoDateTime,
});
export type LoginYes = typeof LoginYes.Type;

export const LoginList = Schema.Struct({
  /** `missing`: no store runs on this server. `unsupported`: none can, as it isn't Linux. */
  store: Schema.Literals(["ready", "missing", "unsupported"]),
  logins: Schema.Array(LoginSummary),
  /** The Yeses that still let an agent use a login. Absent when the store tells none. */
  yeses: Schema.optionalKey(Schema.Array(LoginYes)),
});
export type LoginList = typeof LoginList.Type;

export const LoginSaveInput = Schema.Struct({
  /** The login to change; absent for a new one. */
  id: Schema.optionalKey(PositiveInt),
  name: Schema.String,
  sites: Schema.Array(Schema.String),
  userName: Schema.String,
  /** A password or an API key. Absent keeps the saved one. */
  password: Schema.optionalKey(Schema.RedactedFromValue(Schema.String)),
  /** A 2-factor setup key or its `otpauth://` link. Absent keeps the saved one, null removes it. */
  setupKey: Schema.optionalKey(Schema.NullOr(Schema.RedactedFromValue(Schema.String))),
});
export type LoginSaveInput = typeof LoginSaveInput.Type;

/** What an agent can say a login needs: a password or else a key, and a 2-factor setup key. */
export const LoginNeed = Schema.Literals(["password", "key", "setupKey"]);
export type LoginNeed = typeof LoginNeed.Type;

/** A login as it was saved on an agent's card: what the agent hears of it, which is no value. */
export const LoginSaved = Schema.Struct({
  id: PositiveInt,
  name: Schema.String,
  sites: Schema.Array(Schema.String),
  userName: Schema.String,
});
export type LoginSaved = typeof LoginSaved.Type;

/** A login an agent asks the owner to save, in the agent's words. A card holds no value. */
export const LoginRequest = Schema.Struct({
  name: TrimmedNonEmptyString,
  sites: Schema.Array(Schema.String),
  /** Empty for a key, or when the agent doesn't know it. */
  userName: Schema.String,
  /** `LoginNeed`s. Any string, so a card still shows in an app that doesn't know a newer one. */
  needs: Schema.Array(Schema.String),
  /** The open tab the agent wants to sign in with it once it is saved. */
  signIn: Schema.optionalKey(Schema.Struct({ tab: Schema.String, site: Schema.String })),
  /** Once it is saved: as what, and whether the owner chose to be asked for that sign-in right away. */
  saved: Schema.optionalKey(Schema.Struct({ login: LoginSaved, signIn: Schema.Boolean })),
});
export type LoginRequest = typeof LoginRequest.Type;

const typed = Schema.RedactedFromValue(Schema.String);

/** The owner's answer to that card, from the app to the store. A No goes the way of any private card. */
export const LoginRequestAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  login: Schema.Union([
    /** Only the values of a login that is there: its name, sites and user name stay. */
    Schema.Struct({
      replace: PositiveInt,
      password: Schema.optionalKey(typed),
      setupKey: Schema.optionalKey(typed),
    }),
    Schema.Struct({
      name: Schema.String,
      sites: Schema.Array(Schema.String),
      userName: Schema.String,
      password: typed,
      setupKey: Schema.optionalKey(typed),
      /** The owner saw that there is one for the same site and user name, and wants a second. */
      second: Schema.optionalKey(Schema.Literal(true)),
    }),
  ]),
  signIn: Schema.Boolean,
});
export type LoginRequestAnswerInput = typeof LoginRequestAnswerInput.Type;

export const LoginDeleteInput = Schema.Struct({ id: PositiveInt });
export type LoginDeleteInput = typeof LoginDeleteInput.Type;

/** The store's file as it is on disk: age's text form, readable only with one of its two keys. */
export const LoginFile = Schema.Struct({ file: Schema.String });
export type LoginFile = typeof LoginFile.Type;

export const LOGIN_FAILURE_MESSAGES = {
  unconfirmed: "Only a device the server's owner confirmed can change logins.",
  unchecked: "The login store could not check who is asking, so it changed nothing.",
  invalid_name: "Give the login a name of at most 100 characters.",
  invalid_sites: "Give 1 to 10 sites, such as example.com.",
  invalid_user_name: "The user name is too long, or has a character that can't be typed.",
  invalid_password: "Give a password or key of at most 4096 characters, on one line.",
  invalid_setup_key:
    "That is no 2-factor setup key. Paste the key a site shows, or its otpauth:// link.",
  exists: "There is already a login for this site and user name.",
  not_found: "This login is no longer in the store.",
  full: "The login store is full. Delete a login first.",
  damaged: "The login store can't read its file. Put a downloaded copy back on the server.",
  not_saved: "The login store could not write its file, so it changed nothing.",
  unreachable: "The login store on this server can't be reached.",
  no_answer: "The login store did not answer. Look at the list before you try again.",
} as const;

export const LoginFailureReason = Schema.Literals(
  Object.keys(LOGIN_FAILURE_MESSAGES) as Array<keyof typeof LOGIN_FAILURE_MESSAGES>,
);
export type LoginFailureReason = typeof LoginFailureReason.Type;

/** Carries a reason and nothing else, so no value can travel in it. */
export class LoginStoreError extends Schema.TaggedError<LoginStoreError>()("LoginStoreError", {
  reason: LoginFailureReason,
}) {
  override get message(): string {
    return LOGIN_FAILURE_MESSAGES[this.reason];
  }
}

/**
 * A use of a login that the server is asking the store for right now, and the workflow run whose
 * question the owner said Yes to. The store has the warden read it, to learn whether this server asked.
 */
export const LoginUseAsked = Schema.Struct({ use: Schema.String, run: Schema.String });
export type LoginUseAsked = typeof LoginUseAsked.Type;

/**
 * A change a client asked for that the server is passing on right now, and the client session that
 * asked. The store has the warden read it, to learn whether the owner's own session asked.
 */
export const LoginChange = Schema.Struct({ change: Schema.String, session: Schema.String });
export type LoginChange = typeof LoginChange.Type;
