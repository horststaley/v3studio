// oxlint-disable effecttsgo/node-builtin-import -- APNs speaks only HTTP/2, which Effect's clients and the server's fetch don't; ES256 signing needs node:crypto's raw signature form.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";

import type { PushEnvironment } from "@t3tools/contracts/push";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A push key from the owner's Apple Developer account, as the server keeps it. */
export interface ApplePushKey {
  readonly keyId: string;
  readonly teamId: string;
  readonly privateKey: NodeCrypto.KeyObject;
}

export interface ApplePushTarget {
  readonly token: string;
  readonly topic: string;
  readonly environment: PushEnvironment;
}

export interface ApplePushMessage {
  readonly payload: unknown;
  /** One notification on the phone for every send with the same id. At most 64 bytes. */
  readonly collapseId?: string;
  /** 10 shows it at once; 5 for one that only sets the badge. */
  readonly priority: 5 | 10;
}

/** `gone`: Apple says the token no longer reaches an app, so it is dropped. */
export type ApplePushOutcome = "sent" | "gone" | "failed";

const ORIGINS: Record<PushEnvironment, string> = {
  production: "https://api.push.apple.com",
  development: "https://api.sandbox.push.apple.com",
};

// Apple refuses a token over an hour old, and one renewed more often than every 20 minutes.
const TOKEN_RENEW_MS = 40 * 60_000;
const SEND_TIMEOUT_MS = 15_000;

/** A push that didn't get an answer from Apple: the connection or the request failed. */
export class ApplePushRequestError extends Schema.TaggedError<ApplePushRequestError>()(
  "ApplePushRequestError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.optional(Schema.String) })),
);

const base64Url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** The signed token Apple asks for with every request, from the key's ID and team. */
function providerToken(key: ApplePushKey, issuedAtMs: number) {
  const header = base64Url(JSON.stringify({ alg: "ES256", kid: key.keyId }));
  const claims = base64Url(JSON.stringify({ iss: key.teamId, iat: Math.floor(issuedAtMs / 1000) }));
  const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${claims}`), {
    key: key.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${header}.${claims}.${base64Url(signature)}`;
}

interface Reply {
  readonly status: number;
  readonly reason: string | undefined;
}

/**
 * Sends to Apple's push service over one HTTP/2 connection per host and key, as Apple asks.
 * `origins` and `ca` are for tests, which stand a fake Apple on loopback.
 */
export function makeApplePush(options?: {
  readonly origins?: Partial<Record<PushEnvironment, string>>;
  readonly ca?: string;
  readonly now?: () => number;
}) {
  const now = options?.now ?? Date.now;
  const sessions = new Map<string, NodeHttp2.ClientHttp2Session>();
  const tokens = new Map<string, { readonly token: string; readonly issuedAtMs: number }>();

  const tokenFor = (key: ApplePushKey, renew: boolean) => {
    const id = `${key.teamId}:${key.keyId}`;
    const held = tokens.get(id);
    if (held !== undefined && !renew && now() - held.issuedAtMs < TOKEN_RENEW_MS) return held.token;
    const fresh = { token: providerToken(key, now()), issuedAtMs: now() };
    tokens.set(id, fresh);
    return fresh.token;
  };

  const keyOf = (key: ApplePushKey) => `${key.teamId}:${key.keyId}`;

  /** Closes every connection but the given key's: all of them when there is no key. */
  const closeExcept = (key: Option.Option<ApplePushKey>) => {
    for (const [id, session] of sessions) {
      if (Option.isSome(key) && id.endsWith(` ${keyOf(key.value)}`)) continue;
      session.close();
      sessions.delete(id);
    }
  };

  // A topic-specific key's connection refuses every other key, so each key has its own.
  const sessionFor = (origin: string, key: ApplePushKey) => {
    // A key set in place of another: the old one's connections have nothing more to send.
    closeExcept(Option.some(key));
    const id = `${origin} ${keyOf(key)}`;
    const held = sessions.get(id);
    if (held !== undefined && !held.closed && !held.destroyed) return held;
    const session = NodeHttp2.connect(origin, options?.ca === undefined ? {} : { ca: options.ca });
    // Only its own entry: a dropped connection's close comes after its replacement is made.
    const forget = () => {
      if (sessions.get(id) === session) sessions.delete(id);
    };
    session.on("error", forget);
    session.on("close", forget);
    // Apple tells a connection it's done with GOAWAY, and may leave it open, answering nothing.
    session.on("goaway", () => {
      forget();
      session.close();
    });
    sessions.set(id, session);
    return session;
  };

  const request = (
    key: ApplePushKey,
    target: ApplePushTarget,
    message: ApplePushMessage,
    renew: boolean,
  ) =>
    Effect.callback<Reply, ApplePushRequestError>((resume) => {
      const fail = (detail: string) => resume(Effect.fail(new ApplePushRequestError({ detail })));
      const origin = options?.origins?.[target.environment] ?? ORIGINS[target.environment];
      let session: NodeHttp2.ClientHttp2Session;
      try {
        session = sessionFor(origin, key);
      } catch (cause) {
        fail(String(cause));
        return;
      }
      const stream = session.request({
        ":method": "POST",
        ":path": `/3/device/${target.token}`,
        authorization: `bearer ${tokenFor(key, renew)}`,
        "apns-topic": target.topic,
        "apns-push-type": "alert",
        "apns-priority": String(message.priority),
        ...(message.collapseId === undefined ? {} : { "apns-collapse-id": message.collapseId }),
        "content-type": "application/json",
      });
      let status = 0;
      let body = "";
      stream.setEncoding("utf8");
      stream.setTimeout(SEND_TIMEOUT_MS, () => stream.close(NodeHttp2.constants.NGHTTP2_CANCEL));
      stream.on("response", (headers) => {
        status = Number(headers[":status"] ?? 0);
      });
      stream.on("data", (chunk: string) => {
        body += chunk;
      });
      stream.on("error", (cause) => fail(cause.message));
      stream.on("close", () => {
        if (status === 0) return fail("Apple closed the request.");
        const reason = Option.getOrUndefined(decodeReply(body))?.reason;
        resume(Effect.succeed({ status, reason }));
      });
      stream.end(encodeBody(message.payload));
      return Effect.sync(() => stream.close(NodeHttp2.constants.NGHTTP2_CANCEL));
    }).pipe(
      // Whatever the connection does, a push never waits past this: the next pass tries again.
      Effect.timeoutOrElse({
        duration: SEND_TIMEOUT_MS + 5_000,
        orElse: () => Effect.fail(new ApplePushRequestError({ detail: "Apple did not answer." })),
      }),
    );

  /**
   * One push. A dropped connection is tried once more with the same collapse id, so a phone that
   * got both still shows one; an expired provider token is renewed and tried once more.
   */
  const send = Effect.fn("ApplePush.send")(
    function* (key: ApplePushKey, target: ApplePushTarget, message: ApplePushMessage) {
      let reply = yield* request(key, target, message, false).pipe(
        Effect.catch(() => request(key, target, message, false)),
      );
      if (reply.status === 403 && reply.reason === "ExpiredProviderToken") {
        reply = yield* request(key, target, message, true);
      }
      if (reply.status === 200) return "sent" as const;
      // Unregistered, or a token Apple will never take for this app.
      if (
        reply.status === 410 ||
        (reply.status === 400 &&
          (reply.reason === "BadDeviceToken" || reply.reason === "DeviceTokenNotForTopic"))
      ) {
        return "gone" as const;
      }
      yield* Effect.logWarning("Apple refused a push", {
        status: reply.status,
        reason: reply.reason,
      });
      return "failed" as const;
    },
    Effect.catch((error) =>
      Effect.logWarning("Could not reach Apple's push service", { cause: error.message }).pipe(
        Effect.as("failed" as const),
      ),
    ),
  );

  return {
    send,
    /** Lets go of every connection but the current key's, as a cleared or replaced key asks. */
    closeExcept: (key: Option.Option<ApplePushKey>) => Effect.sync(() => closeExcept(key)),
    close: Effect.sync(() => closeExcept(Option.none())),
    connected: () => sessions.size > 0,
  };
}

export type ApplePush = ReturnType<typeof makeApplePush>;
