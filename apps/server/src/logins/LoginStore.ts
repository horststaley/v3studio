/**
 * Passes the logins page's requests on to `loop-vault`, the service that keeps them, over its Unix
 * socket: one JSON line each way. A password or key is in this process only while its save is under
 * way. Nothing here logs, stores or throws a request or a reply: a failure is a reason and no more.
 */
import * as NodeNet from "node:net";

import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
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

/** Longer than the store waits for the warden, so its own answer comes first. */
const ANSWER_WITHIN = Duration.seconds(30);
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
    }),
  ),
});
const Done = Schema.Struct({ ok: Schema.Literal(true) });
const File = Schema.Struct({ ok: Schema.Literal(true), file: Schema.String });

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeListed = Schema.decodeEffect(Schema.fromJsonString(Schema.Union([Listed, Refusal])));
const decodeDone = Schema.decodeEffect(Schema.fromJsonString(Schema.Union([Done, Refusal])));
const decodeFile = Schema.decodeEffect(Schema.fromJsonString(Schema.Union([File, Refusal])));
const isRefusal = Schema.is(Refusal);
const isReason = Schema.is(LoginFailureReason);
const failed = (reason: LoginFailureReason) => new LoginStoreError({ reason });

/** The page's reason for a refusal; one this server doesn't know is a store it can't talk to. */
const refusalReason = (code: string): LoginFailureReason =>
  code === "unsure" ? "no_answer" : isReason(code) ? code : "unreachable";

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
    /** `session` is the signed-in app that asks; without one the store is not even asked. */
    readonly save: (
      input: LoginSaveInput,
      session: AuthSessionId | undefined,
    ) => Effect.Effect<void, LoginStoreError>;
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
  }
>()("t3/logins/LoginStore") {}

export const make = Effect.gen(function* () {
  const path = yield* socketPath;
  const platform = yield* HostProcess.Platform;
  const random = yield* SecureRandom.SecureRandom;
  const changes = new Map<string, AuthSessionId>();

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

  const change = Effect.fnUntraced(function* (
    session: AuthSessionId | undefined,
    request: (id: string) => object,
  ) {
    if (session === undefined) return yield* failed("unconfirmed");
    const id = Buffer.from(yield* random.randomBytes(32)).toString("hex");
    yield* Effect.acquireUseRelease(
      Effect.sync(() => changes.set(id, session)),
      () => ask(decodeDone, request(id)).pipe(present),
      () => Effect.sync(() => changes.delete(id)),
    );
  });

  return LoginStore.of({
    list:
      platform !== "linux"
        ? Effect.succeed({ store: "unsupported", logins: [] })
        : ask(decodeListed, { op: "list" }).pipe(
            Effect.map(({ logins }): LoginList => ({
              store: "ready",
              logins: logins.map(({ id, name, sites, user_name, has_code }) => ({
                id,
                name,
                sites,
                userName: user_name,
                hasCode: has_code,
              })),
            })),
            Effect.catchTags({
              NoStore: () => Effect.succeed<LoginList>({ store: "missing", logins: [] }),
            }),
          ),
    save: Effect.fn("LoginStore.save")((input, session) =>
      change(session, (id) => ({
        ...(input.id === undefined ? { op: "add" } : { op: "change", id: input.id }),
        change: id,
        login: {
          name: input.name,
          sites: input.sites,
          user_name: input.userName,
          ...(input.password === undefined ? {} : { password: Redacted.value(input.password) }),
          ...(input.setupKey === undefined
            ? {}
            : { setup_key: input.setupKey === null ? null : Redacted.value(input.setupKey) }),
        },
      })),
    ),
    delete: Effect.fn("LoginStore.delete")((input, session) =>
      change(session, (id) => ({ op: "delete", change: id, id: input.id })),
    ),
    file: ask(decodeFile, { op: "file" }).pipe(
      present,
      Effect.map(({ file }) => ({ file })),
    ),
    takeSession: (id) => {
      const session = changes.get(id) ?? null;
      changes.delete(id);
      return session;
    },
  });
});

export const layer = Layer.effect(LoginStore, make);
