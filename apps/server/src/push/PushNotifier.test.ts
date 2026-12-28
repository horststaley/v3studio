// oxlint-disable effecttsgo/node-builtin-import -- A stand-in for Apple's push service needs an HTTP/2 TLS server, and the test makes its own push key.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";
import type * as NodeNet from "node:net";

import { it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { afterAll, beforeAll, beforeEach, describe, expect } from "vite-plus/test";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { type ApplePushKey, makeApplePush } from "./ApplePush.ts";
import { makeNotifier, projectOfSubject, sendNotices } from "./PushNotifier.ts";

// Non-secret, self-signed 127.0.0.1 certificate, valid until 2126 (the one outboundHttp.test.ts uses).
const TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3EwCztQysKTvzdcR
g0LWq+axzUd4tHi9PyMdqh7PlGShRANCAARfQpoLgv/tOsHWCLriDza7Ruaey2b7
mR/nS6mLu6W7+agkEqDm0mE3F/ngpPjL4Jj0IGadeMcKNKFRSBgiLdfn
-----END PRIVATE KEY-----
`;
const TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIBsDCCAVagAwIBAgIUWbn2Wt5kTxii1UU57NJMt/wTaUgwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZdDNjb2RlIG91dGJvdW5kIGh0dHAgdGVzdDAgFw0yNjEwMTEy
MjQyMzZaGA8yMTI2MDkxNzIyNDIzNlowJDEiMCAGA1UEAwwZdDNjb2RlIG91dGJv
dW5kIGh0dHAgdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABF9CmguC/+06
wdYIuuIPNrtG5p7LZvuZH+dLqYu7pbv5qCQSoObSYTcX+eCk+MvgmPQgZp14xwo0
oVFIGCIt1+ejZDBiMB0GA1UdDgQWBBSsekAc30Q/zdIE/tvVDQKJL5oiCDAfBgNV
HSMEGDAWgBSsekAc30Q/zdIE/tvVDQKJL5oiCDAPBgNVHRMBAf8EBTADAQH/MA8G
A1UdEQQIMAaHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIgebUrkyP56242EJB7nCV7
A+Ke/q0rNPya3fjQa9O5B+kCIQC1SfmdNaFcNJ4JINlus4FfrRnfKiADS2MIJR9f
99BN0A==
-----END CERTIFICATE-----
`;

// A made-up push key, made here and never Apple's.
const pushKeys = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const KEY: ApplePushKey = {
  keyId: "TESTKEY123",
  teamId: "TEAMTEST12",
  privateKey: pushKeys.privateKey,
};
const TOKEN = "ab".repeat(32);
const SESSION = AuthSessionId.make("session-phone");

interface Received {
  readonly path: string;
  readonly headers: NodeHttp2.IncomingHttpHeaders;
  readonly body: {
    readonly aps: Record<string, unknown>;
    readonly body?: { readonly asking?: string; readonly threadId?: string };
  };
}
const received: Array<Received> = [];
// What the fake answers, one per request; then 200.
let replies: Array<{ readonly status: number; readonly reason?: string; readonly goaway?: true }> =
  [];

const fakeApple = NodeHttp2.createSecureServer(
  { key: TLS_KEY, cert: TLS_CERT },
  (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      received.push({ path: request.url, headers: request.headers, body: JSON.parse(body) });
      const reply = replies.shift() ?? { status: 200 };
      // Apple ending a connection: it says GOAWAY and answers nothing more on it.
      if (reply.goaway) {
        request.stream.session?.goaway();
        return;
      }
      response.statusCode = reply.status;
      response.end(reply.reason === undefined ? "" : JSON.stringify({ reason: reply.reason }));
    });
  },
);
let origin = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => fakeApple.listen(0, "127.0.0.1", resolve));
  origin = `https://127.0.0.1:${(fakeApple.address() as NodeNet.AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => fakeApple.close(() => resolve()));
});
// What the workflows say is open when the notifier checks again before a push; unset, unknown.
let openNow: ReadonlySet<string> | undefined;
beforeEach(() => {
  received.length = 0;
  replies = [];
  openNow = undefined;
  delivered = new Set();
});

const question = (asking: string): WorkflowQuestion => ({
  runId: "run-1",
  name: "merge",
  request: { title: "Merge the made-up change?" },
  askedAt: "2026-12-25T10:00:00.000Z",
  asking,
  thread: null,
});

const signIn = (expiresAt = "2126-01-01T00:00:00.000Z", revokedAt: string | null = null) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at, revoked_at)
      VALUES (${SESSION}, 'owner', '[]', 'pairing', '2026-12-25T09:00:00.000Z', ${expiresAt}, ${revokedAt})
    `,
  );

// The askings of the last list delivered, which is what the workflows say is open unless a
// test sets `openNow`.
let delivered: ReadonlySet<string> = new Set();
const notifier = (key: Option.Option<ApplePushKey> = Option.some(KEY)) =>
  Effect.map(
    makeNotifier({
      apple: makeApplePush({ origins: { production: origin }, ca: TLS_CERT }),
      currentKey: Effect.succeed(key),
      bodyOf: () => Effect.succeed("Made-up project"),
      openNow: Effect.sync(() => Option.some(openNow ?? delivered)),
    }),
    (made) => ({
      ...made,
      deliver: (next: ReadonlyArray<WorkflowQuestion>) =>
        Effect.suspend(() => {
          delivered = new Set(next.flatMap((each) => (each.asking ? [each.asking] : [])));
          return made.deliver(next);
        }),
    }),
  );

const phone = { token: TOKEN, topic: "io.example.app", environment: "production" } as const;

describe("PushNotifier", () => {
  it.effect("tells a phone of each asking once, also after a restart, and clears its badge", () =>
    Effect.gen(function* () {
      yield* signIn();
      const first = yield* notifier();
      yield* first.deliver([]);
      expect(yield* first.service.register(SESSION, phone)).toEqual({ ready: true });

      yield* first.deliver([question("a1")]);
      yield* first.deliver([question("a1")]);
      expect(received).toHaveLength(1);
      const [push] = received;
      expect(push?.path).toBe(`/3/device/${TOKEN}`);
      expect(push?.headers["apns-topic"]).toBe("io.example.app");
      expect(push?.headers["apns-push-type"]).toBe("alert");
      expect(push?.headers["apns-collapse-id"]).toBe("a1");
      expect(push?.body).toEqual({
        aps: {
          alert: { title: "Needs your answer", body: "Made-up project" },
          sound: "default",
          badge: 1,
        },
        body: { asking: "a1" },
      });
      // Signed with the key, as Apple checks it.
      const [header, claims, signature] = String(push?.headers.authorization)
        .replace("bearer ", "")
        .split(".");
      expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({
        alg: "ES256",
        kid: "TESTKEY123",
      });
      expect(JSON.parse(Buffer.from(claims!, "base64url").toString()).iss).toBe("TEAMTEST12");
      expect(
        NodeCrypto.verify(
          "sha256",
          Buffer.from(`${header}.${claims}`),
          { key: pushKeys.publicKey, dsaEncoding: "ieee-p1363" },
          Buffer.from(signature!, "base64url"),
        ),
      ).toBe(true);

      // A restarted server finds it told, so it doesn't tell again.
      const second = yield* notifier();
      yield* second.deliver([question("a1")]);
      expect(received).toHaveLength(1);

      // Asked again, it is a new asking, and tells again.
      yield* second.deliver([question("a1"), question("a2")]);
      expect(received.map((each) => each.body.body?.asking)).toEqual(["a1", "a2"]);

      // Answered: a silent push sets the badge to what is left.
      received.length = 0;
      yield* second.deliver([]);
      expect(received).toHaveLength(1);
      expect(received[0]?.body).toEqual({ aps: { badge: 0 } });
      expect(received[0]?.headers["apns-priority"]).toBe("5");
      expect(received[0]?.headers["apns-collapse-id"]).toBeUndefined();
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("does not tell a new phone of questions already open", () =>
    Effect.gen(function* () {
      yield* signIn();
      const { service, deliver } = yield* notifier();
      yield* deliver([question("a1")]);
      yield* service.register(SESSION, phone);
      yield* deliver([question("a1")]);
      expect(received).toHaveLength(0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("sends nothing without a key", () =>
    Effect.gen(function* () {
      yield* signIn();
      const { service, deliver } = yield* notifier(Option.none());
      yield* deliver([]);
      expect(yield* service.register(SESSION, phone)).toEqual({ ready: false });
      yield* deliver([question("a1")]);
      expect(received).toHaveLength(0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("drops the token of a revoked session", () =>
    Effect.gen(function* () {
      yield* signIn("2126-01-01T00:00:00.000Z", "2026-12-25T09:30:00.000Z");
      const { service, deliver } = yield* notifier();
      yield* deliver([]);
      yield* service.register(SESSION, phone);
      yield* deliver([question("a1")]);
      expect(received).toHaveLength(0);
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`SELECT token FROM push_devices`).toEqual([]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("drops a token Apple says is gone", () =>
    Effect.gen(function* () {
      yield* signIn();
      const { service, deliver } = yield* notifier();
      yield* deliver([]);
      yield* service.register(SESSION, phone);
      replies = [{ status: 410, reason: "Unregistered" }];
      yield* deliver([question("a1")]);
      yield* deliver([question("a1"), question("a2")]);
      expect(received).toHaveLength(1);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("renews an expired provider token once", () =>
    Effect.gen(function* () {
      yield* signIn();
      const { service, deliver } = yield* notifier();
      yield* deliver([]);
      yield* service.register(SESSION, phone);
      replies = [{ status: 403, reason: "ExpiredProviderToken" }];
      yield* deliver([question("a1")]);
      expect(received).toHaveLength(2);
      expect(received[0]?.headers.authorization).not.toBe(received[1]?.headers.authorization);
      yield* deliver([question("a1")]);
      expect(received).toHaveLength(2);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("tells a phone after Apple's outage, even if it registered again meanwhile", () =>
    Effect.gen(function* () {
      yield* signIn();
      const { service, deliver, retry } = yield* notifier();
      yield* deliver([]);
      yield* service.register(SESSION, phone);
      replies = [{ status: 503, reason: "ServiceUnavailable" }];
      yield* deliver([question("a1")]);
      // The app opening registers again; that mustn't count as told.
      yield* service.register(SESSION, phone);
      yield* retry;
      yield* retry;
      expect(received.map((each) => each.body.body?.asking)).toEqual(["a1", "a1"]);
      yield* deliver([question("a1")]);
      expect(received).toHaveLength(2);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("sends a workflow's notice once, opening its thread, even when Apple is down", () =>
    Effect.gen(function* () {
      yield* signIn();
      const { service, notify, retry } = yield* notifier();
      yield* service.register(SESSION, phone);
      const threadId = "thread-dispatcher";
      const notice = { title: "Daily digest", projectId: "project-1", threadId };
      const kept = new Map<string, unknown>([
        ["phone-notices/1", notice],
        ["phone-notices/2", { title: 7 }],
      ]);
      const send = sendNotices({
        stored: () =>
          Effect.sync(() => [...kept].map(([key, value]) => ({ key, value: value as never }))),
        storeDelete: (key) => Effect.sync(() => void kept.delete(key)),
        tell: ({ title }, id) =>
          notify({ id, title, body: "Made-up project", environmentId: "server-1", threadId }),
      });
      replies = [{ status: 503, reason: "ServiceUnavailable" }];
      yield* send;
      expect(kept.size).toBe(0);
      yield* send;
      yield* retry;
      expect(received.map((each) => each.body)).toEqual([
        {
          aps: { alert: { title: "Daily digest", body: "Made-up project" }, sound: "default" },
          body: { environmentId: "server-1", threadId },
        },
      ]);
      // The next has an id of its own, else it would take the first's place on the phone.
      kept.set("phone-notices/3", notice);
      yield* send;
      const ids = received.map((each) => each.headers["apns-collapse-id"]);
      expect(new Set(ids).size).toBe(2);
      for (const id of ids) expect(id).toMatch(/^[0-9a-f]{64}$/);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("moves a session's phone to its new token", () =>
    Effect.gen(function* () {
      yield* signIn();
      const { service, deliver } = yield* notifier();
      yield* deliver([]);
      yield* service.register(SESSION, phone);
      yield* deliver([question("a1")]);
      const rotated = { ...phone, token: "cd".repeat(32) };
      yield* service.register(SESSION, rotated);
      yield* deliver([question("a1"), question("a2")]);
      expect(received.map((each) => [each.path, each.body.body?.asking])).toEqual([
        [`/3/device/${TOKEN}`, "a1"],
        [`/3/device/${rotated.token}`, "a2"],
      ]);
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`SELECT token FROM push_devices`).toEqual([{ token: rotated.token }]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("sends nothing for an asking answered or a session revoked since the pass began", () =>
    Effect.gen(function* () {
      yield* signIn();
      const { service, deliver } = yield* notifier();
      yield* deliver([]);
      yield* service.register(SESSION, phone);
      openNow = new Set();
      yield* deliver([question("a1")]);
      expect(received).toHaveLength(0);
      openNow = new Set(["a2"]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE auth_sessions SET revoked_at = '2026-12-25T09:30:00.000Z'`;
      yield* service.register(SESSION, phone);
      yield* deliver([question("a1"), question("a2")]);
      expect(received).toHaveLength(0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "drops a token Apple will never take, and lets go of Apple once the key is cleared",
    () =>
      Effect.gen(function* () {
        yield* signIn();
        const apple = makeApplePush({ origins: { production: origin }, ca: TLS_CERT });
        let key: Option.Option<ApplePushKey> = Option.some(KEY);
        const { service, deliver, retry } = yield* makeNotifier({
          apple,
          currentKey: Effect.sync(() => key),
          bodyOf: () => Effect.succeed("Made-up project"),
          openNow: Effect.succeedSome(new Set(["a1", "a2"])),
        });
        yield* deliver([]);
        yield* service.register(SESSION, phone);
        yield* deliver([question("a1")]);
        expect(apple.connected()).toBe(true);
        key = Option.none();
        yield* retry;
        expect(apple.connected()).toBe(false);

        key = Option.some(KEY);
        replies = [{ status: 400, reason: "BadDeviceToken" }];
        yield* deliver([question("a1"), question("a2")]);
        const sql = yield* SqlClient.SqlClient;
        expect(yield* sql`SELECT token FROM push_devices WHERE gone = 0`).toEqual([]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("tells a new token of what its session's gone one missed", () =>
    Effect.gen(function* () {
      yield* signIn();
      const { service, deliver, retry } = yield* notifier();
      yield* deliver([]);
      yield* service.register(SESSION, phone);
      replies = [{ status: 410, reason: "Unregistered" }];
      yield* deliver([question("a1")]);
      const rotated = { ...phone, token: "cd".repeat(32) };
      yield* service.register(SESSION, rotated);
      // No question changes: the minute tick tells the new token.
      yield* retry;
      expect(received.map((each) => each.path)).toEqual([
        `/3/device/${TOKEN}`,
        `/3/device/${rotated.token}`,
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("tells of questions already open once a key is set, and not those open at opt-in", () =>
    Effect.gen(function* () {
      yield* signIn();
      let key: Option.Option<ApplePushKey> = Option.none();
      const { service, deliver, retry } = yield* makeNotifier({
        apple: makeApplePush({ origins: { production: origin }, ca: TLS_CERT }),
        currentKey: Effect.sync(() => key),
        bodyOf: () => Effect.succeed("Made-up project"),
        openNow: Effect.sync(() => Option.some(openNow ?? new Set<string>())),
      });
      // The phone registers before the first list comes: a0 is open, so it isn't sent.
      openNow = new Set(["a0"]);
      yield* service.register(SESSION, phone);
      openNow = new Set(["a0", "a1"]);
      yield* deliver([question("a0"), question("a1")]);
      expect(received).toHaveLength(0);
      key = Option.some(KEY);
      yield* retry;
      expect(received.map((each) => each.body.body?.asking)).toEqual(["a1"]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("sends on a new connection after Apple's GOAWAY", () =>
    Effect.gen(function* () {
      yield* signIn();
      const { service, deliver } = yield* notifier();
      yield* deliver([]);
      yield* service.register(SESSION, phone);
      yield* deliver([question("a1")]);
      replies = [{ status: 200, goaway: true }];
      yield* deliver([question("a1"), question("a2")]);
      yield* deliver([question("a1"), question("a2"), question("a3")]);
      expect(received.map((each) => each.body.body?.asking)).toEqual(["a1", "a2", "a2", "a3"]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});

it("names the project a dispatcher's card was made for, and none for another thread's", () => {
  const about = (address: Record<string, string>) =>
    projectOfSubject({ kind: "thread", key: "thread-1", address, title: "", url: null });
  expect(about({ threadId: "thread-1", projectId: "project-1" })).toEqual(Option.some("project-1"));
  expect(about({ threadId: "thread-1" })).toEqual(Option.none());
});
