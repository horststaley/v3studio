/**
 * Passes the logins page's requests on to `loop-vault`, the service that keeps them, over its Unix
 * socket: one JSON line each way. It also asks the store for a login's values, for a use the owner said
 * Yes to. A password or key is in this process only while its save or its use is under way. Nothing here
 * logs, stores or throws a request or a reply: a failure is a reason and no more.
 */
import * as NodeNet from "node:net";

import { type AuthSessionId, PositiveInt } from "@t3tools/contracts/baseSchemas";
import {
  LoginFailureReason,
  type LoginDeleteInput,
  type LoginFile,
  type LoginList,
  type LoginSaveInput,
  LoginStoreError,
} from "@t3tools/contracts/login";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

/** Where `loop/vault/setup.sh` has the store listen. */
const socketPath = Config.String("T3CODE_LOGIN_STORE").pipe(
  Config.withDefault("/run/loop-vault/sock"),
);

/** Longer than the store waits for the warden, which it asks twice for a use, so its answer comes first. */
const ANSWER_WITHIN = Duration.seconds(45);
/** Well above the file of a full store. */
const MAX_REPLY_BYTES = 16 * 1024 * 1024;

const Refusal = Schema.Struct({ ok: Schema.Literal(false), code: Schema.String });
const Listed = Schema.Struct({
  ok: Schema.Literal(true),
  logins: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      name: Schema.String,
      sites: Schema.Array(Schema.String),
      user_name: Schema.String,
      has_code: Schema.Boolean,
      last_use: Schema.optionalKey(
        Schema.Struct({ at: Schema.Int, thread_title: Schema.String, project: Schema.String }),
      ),
    }),
  ),
  yeses: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        run: Schema.String,
        login: Schema.Int,
        site: Schema.String,
        thread: Schema.String,
        thread_title: Schema.String,
        project: Schema.String,
        /** Absent for a Yes that covers every tab of its thread. */
        tab: Schema.optionalKey(Schema.String),
        until: Schema.Int,
      }),
    ),
  ),
});
/** The values a use needs, and until when its Yes holds, in seconds since 1970. */
const Used = Schema.Struct({
  ok: Schema.Literal(true),
  user_name: Schema.optionalKey(Schema.RedactedFromValue(Schema.String)),
  password: Schema.RedactedFromValue(Schema.String),
  code: Schema.optionalKey(Schema.RedactedFromValue(Schema.String)),
  until: Schema.Int,
});
export type UsedLogin = typeof Used.Type;
const Done = Schema.Struct({ ok: Schema.Literal(true) });
const Added = Schema.Struct({ ok: Schema.Literal(true), id: PositiveInt });
const File = Schema.Struct({ ok: Schema.Literal(true), file: Schema.String });

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeListed = Schema.decodeEffect(Schema.fromJsonString(Schema.Union([Listed, Refusal])));
const decodeUsed = Schema.decodeEffect(Schema.fromJsonString(Schema.Union([Used, Refusal])));
const decodeDone = Schema.decodeEffect(Schema.fromJsonString(Schema.Union([Done, Refusal])));
const decodeAdded = Schema.decodeEffect(Schema.fromJsonString(Schema.Union([Added, Refusal])));
const decodeFile = Schema.decodeEffect(Schema.fromJsonString(Schema.Union([File, Refusal])));
const isRefusal = Schema.is(Refusal);
const isReason = Schema.is(LoginFailureReason);
const failed = (reason: LoginFailureReason) => new LoginStoreError({ reason });

/** The page's reason for a refusal; one this server doesn't know is a store it can't talk to. */
const refusalReason = (code: string): LoginFailureReason =>
  code === "unsure" ? "no_answer" : isReason(code) ? code : "unreachable";

/** Where a login is used: a tab of the server's browser, or a header of an MCP server's settings. */
export type LoginTarget =
  | { readonly tab: string }
  | { readonly server: string; readonly header: string; readonly scope: "all" | "project" };

export interface LoginUseRequest {
  /** The run whose question the owner said Yes to. */
  readonly run: string;
  readonly login: number;
  readonly site: string;
  readonly thread: string;
  readonly target: LoginTarget;
}

/** A Yes that still holds, as the store tells it. */
export interface HeldYes extends Omit<LoginUseRequest, "target"> {
  /** The one tab it is for; absent when it covers every tab of its thread. */
  readonly tab?: string | undefined;
  /** Its end, in seconds since 1970. */
  readonly until: number;
}

const USE_REFUSALS = {
  no_yes:
    "The owner's Yes doesn't count. It has to be signed on a phone that is added to this server, less than an hour ago.",
  ended: "The owner's Yes for this login has ended.",
  other_use:
    "The owner's Yes is for another login, site or place, or the login was changed after it.",
} as const;
type UseRefusal = keyof typeof USE_REFUSALS;

/** Why the store gave no values for a use. */
export class LoginUseRefused extends Schema.TaggedError<LoginUseRefused>()("LoginUseRefused", {
  reason: Schema.Literals(Object.keys(USE_REFUSALS) as Array<UseRefusal>),
}) {
  override get message(): string {
    return USE_REFUSALS[this.reason];
  }
}

const isUseRefusal = (code: string): code is UseRefusal => Object.hasOwn(USE_REFUSALS, code);
const isoTime = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(seconds * 1000));

/** Whether no store is there, as against one that doesn't let this server in or is busy. */
class NoStore extends Schema.TaggedError<NoStore>()("NoStore", {}) {}

/** Sends one line and reads the one line that comes back. */
const exchange = (path: string, line: string) =>
  Effect.callback<string, LoginStoreError | NoStore>((resume) => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    let sent = false;
    const socket = NodeNet.createConnection(path);
    // After the line went out the store may have done as asked, so only the list can tell.
    const lost = () => resume(Effect.fail(failed(sent ? "no_answer" : "unreachable")));
    socket.once("connect", () => {
      sent = true;
      socket.write(`${line}\n`);
    });
    socket.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_REPLY_BYTES) {
        socket.destroy();
        return lost();
      }
      chunks.push(chunk);
      if (chunk.at(-1) !== 0x0a) return;
      socket.destroy();
      resume(Effect.succeed(Buffer.concat(chunks).toString("utf8")));
    });
    socket.once("error", (error: NodeJS.ErrnoException) =>
      sent || error.code !== "ENOENT" ? lost() : resume(Effect.fail(new NoStore())),
    );
    socket.once("close", lost);
    return Effect.sync(() => socket.destroy());
  }).pipe(
    Effect.timeoutOrElse({
      duration: ANSWER_WITHIN,
      orElse: () => Effect.fail(failed("no_answer")),
    }),
  );

export class LoginStore extends Context.Service<
  LoginStore,
  {
    readonly list: Effect.Effect<LoginList, LoginStoreError>;
    /**
     * The saved login's number. `session` is the signed-in app that asks; without one the store is not
     * even asked.
     */
    readonly save: (
      input: LoginSaveInput,
      session: AuthSessionId | undefined,
    ) => Effect.Effect<number, LoginStoreError>;
    readonly delete: (
      input: LoginDeleteInput,
      session: AuthSessionId | undefined,
    ) => Effect.Effect<void, LoginStoreError>;
    readonly file: Effect.Effect<LoginFile, LoginStoreError>;
    /**
     * Who asked for a change that is being passed on right now; null for any other. It tells once, so
     * a change's number counts for that change alone: the request's trace shows it afterwards.
     */
    readonly takeSession: (change: string) => AuthSessionId | null;
    /** The values of one login, for a use the owner said Yes to: the store checks that itself. */
    readonly use: (
      request: LoginUseRequest,
    ) => Effect.Effect<UsedLogin, LoginStoreError | LoginUseRefused>;
    /** The run a use that is being asked for right now is for; it tells once, as `takeSession`. */
    readonly takeRun: (use: string) => string | null;
    /** The Yeses that still hold; none where there is no store. */
    readonly held: Effect.Effect<ReadonlyArray<HeldYes>, LoginStoreError>;
    /** Ends the Yeses for one thread, or without one every Yes. */
    readonly endYeses: (thread?: string) => Effect.Effect<void, LoginStoreError>;
  }
>()("t3/logins/LoginStore") {}

export const make = Effect.gen(function* () {
  const path = yield* socketPath;
  const platform = yield* HostProcess.Platform;
  const random = yield* SecureRandom.SecureRandom;
  const changes = new Map<string, AuthSessionId>();
  const uses = new Map<string, string>();
  const newNumber = Effect.map(random.randomBytes(32), (bytes) =>
    Buffer.from(bytes).toString("hex"),
  );
  const taken = <A>(from: Map<string, A>, number: string) => {
    const known = from.get(number) ?? null;
    from.delete(number);
    return known;
  };

  const ask = Effect.fnUntraced(function* <A, E>(
    decode: (text: string) => Effect.Effect<A | typeof Refusal.Type, E>,
    request: object,
  ) {
    const text = yield* exchange(path, encodeRequest(request));
    // The parser's own words quote the reply, so they stop here.
    const answer = yield* decode(text).pipe(Effect.mapError(() => failed("unreachable")));
    if (isRefusal(answer)) return yield* failed(refusalReason(answer.code));
    return answer;
  });
  const present = <A>(asked: Effect.Effect<A, LoginStoreError | NoStore>) =>
    asked.pipe(Effect.catchTags({ NoStore: () => Effect.fail(failed("unreachable")) }));

  const change = Effect.fnUntraced(function* <A, E>(
    session: AuthSessionId | undefined,
    decode: (text: string) => Effect.Effect<A | typeof Refusal.Type, E>,
    request: (id: string) => object,
  ) {
    if (session === undefined) return yield* failed("unconfirmed");
    const id = yield* newNumber;
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => changes.set(id, session)),
      () => ask(decode, request(id)).pipe(present),
      () => Effect.sync(() => changes.delete(id)),
    );
  });

  return LoginStore.of({
    list:
      platform !== "linux"
        ? Effect.succeed({ store: "unsupported", logins: [] })
        : ask(decodeListed, { op: "list" }).pipe(
            Effect.map(({ logins, yeses }): LoginList => ({
              store: "ready",
              logins: logins.map(({ id, name, sites, user_name, has_code, last_use }) => ({
                id,
                name,
                sites,
                userName: user_name,
                hasCode: has_code,
                ...(last_use === undefined
                  ? {}
                  : {
                      lastUse: {
                        at: isoTime(last_use.at),
                        thread: last_use.thread_title,
                        project: last_use.project,
                      },
                    }),
              })),
              ...(yeses === undefined
                ? {}
                : {
                    yeses: yeses.map(({ login, site, thread_title, project, until }) => ({
                      loginId: login,
                      site,
                      thread: thread_title,
                      project,
                      until: isoTime(until),
                    })),
                  }),
            })),
            Effect.catchTags({
              NoStore: () => Effect.succeed<LoginList>({ store: "missing", logins: [] }),
            }),
          ),
    save: Effect.fn("LoginStore.save")(function* (input, session) {
      const { id, name, sites, userName, password, setupKey } = input;
      const login = {
        name,
        sites,
        user_name: userName,
        ...(password === undefined ? {} : { password: Redacted.value(password) }),
        ...(setupKey === undefined
          ? {}
          : { setup_key: setupKey === null ? null : Redacted.value(setupKey) }),
      };
      if (id === undefined) {
        return (yield* change(session, decodeAdded, (change) => ({ op: "add", change, login }))).id;
      }
      yield* change(session, decodeDone, (change) => ({ op: "change", id, change, login }));
      return id;
    }),
    delete: Effect.fn("LoginStore.delete")((input, session) =>
      change(session, decodeDone, (id) => ({ op: "delete", change: id, id: input.id })).pipe(
        Effect.asVoid,
      ),
    ),
    file: ask(decodeFile, { op: "file" }).pipe(
      present,
      Effect.map(({ file }) => ({ file })),
    ),
    takeSession: (id) => taken(changes, id),
    use: Effect.fn("LoginStore.use")(function* (request) {
      const number = yield* newNumber;
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => uses.set(number, request.run)),
        () => exchange(path, encodeRequest({ op: "use", use: number, ...request })).pipe(present),
        () => Effect.sync(() => uses.delete(number)),
      ).pipe(
        Effect.flatMap((text) =>
          decodeUsed(text).pipe(Effect.mapError(() => failed("unreachable"))),
        ),
        Effect.filterOrFail(
          (answer) => !isRefusal(answer),
          (answer) => {
            const code = isRefusal(answer) ? answer.code : "";
            return isUseRefusal(code)
              ? new LoginUseRefused({ reason: code })
              : failed(refusalReason(code));
          },
        ),
      );
    }),
    takeRun: (number) => taken(uses, number),
    held:
      platform !== "linux"
        ? Effect.succeed([])
        : ask(decodeListed, { op: "list" }).pipe(
            Effect.map(({ yeses = [] }): ReadonlyArray<HeldYes> => yeses),
            Effect.catchTags({ NoStore: () => Effect.succeed([]) }),
          ),
    endYeses: Effect.fn("LoginStore.endYeses")((thread) =>
      ask(decodeDone, { op: "end", ...(thread === undefined ? {} : { thread }) }).pipe(
        present,
        Effect.asVoid,
      ),
    ),
  });
});

export const layer = Layer.effect(LoginStore, make);
