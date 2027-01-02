import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import { LoginSaveInput } from "@t3tools/contracts/login";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as LoginHttp from "./http.ts";
import * as LoginStore from "./LoginStore.ts";
import { recorded, startTestStore } from "./testStore.ts";

const PHONE = AuthSessionId.make("phone");
const PASSWORD = "Winter-Kettle-41";
const SETUP_KEY = "JBSWY3DPEHPK3PXP";

const save: LoginSaveInput = {
  name: "Shop",
  sites: ["shop.example.com"],
  userName: "ana@example.com",
  password: Redacted.make(PASSWORD),
  setupKey: Redacted.make(SETUP_KEY),
};

const storeAt = (path: string, platform: NodeJS.Platform = "linux") =>
  LoginStore.make.pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provide(
      ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_LOGIN_STORE: path } })),
    ),
  );
const reasonOf = <A, E extends { readonly _tag: string }>(asked: Effect.Effect<A, E>) =>
  Effect.flip(asked).pipe(Effect.map((error) => ("reason" in error ? error.reason : error._tag)));

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom))("LoginStore", (it) => {
  it.effect("lists what the store tells, and tells no store from one that is there", () =>
    Effect.gen(function* () {
      const store = yield* startTestStore(
        () =>
          `${JSON.stringify({ ok: true, logins: [{ id: 3, name: "Shop", sites: ["shop.example.com"], user_name: "ana", has_code: true }] })}\n`,
      );
      expect(yield* (yield* storeAt(store.path)).list).toEqual({
        store: "ready",
        logins: [
          { id: 3, name: "Shop", sites: ["shop.example.com"], userName: "ana", hasCode: true },
        ],
      });
      expect(store.lines).toEqual(['{"op":"list"}']);
      expect(yield* (yield* storeAt(store.path, "darwin")).list).toEqual({
        store: "unsupported",
        logins: [],
      });
    }),
  );

  it.effect("passes a change on whole, and tells once who asked", () =>
    Effect.gen(function* () {
      let logins: LoginStore.LoginStore["Service"] | undefined;
      const seen: Array<string | null> = [];
      const store = yield* startTestStore((line) => {
        const { change } = JSON.parse(line);
        seen.push(logins!.takeSession(change), logins!.takeSession(change));
        return '{"ok":true,"id":1}\n';
      });
      logins = yield* storeAt(store.path);
      yield* logins.save(save, PHONE);
      yield* logins.save(
        { id: 1, name: "S", sites: ["a.example"], userName: "", setupKey: null },
        PHONE,
      );
      yield* logins.delete({ id: 1 }, PHONE);
      const [add, change, remove] = store.lines.map((line) => JSON.parse(line));
      expect(add).toEqual({
        op: "add",
        change: expect.stringMatching(/^[0-9a-f]{64}$/),
        login: {
          name: "Shop",
          sites: ["shop.example.com"],
          user_name: "ana@example.com",
          password: PASSWORD,
          setup_key: SETUP_KEY,
        },
      });
      // No password is one the store keeps; no setup key is one it takes away.
      expect(change).toEqual({
        op: "change",
        id: 1,
        change: expect.any(String),
        login: { name: "S", sites: ["a.example"], user_name: "", setup_key: null },
      });
      expect(remove).toEqual({ op: "delete", id: 1, change: expect.any(String) });
      expect(new Set([add.change, change.change, remove.change]).size).toBe(3);
      expect(seen).toEqual([PHONE, null, PHONE, null, PHONE, null]);
    }),
  );

  it.effect("asks for a login's values by a number that names its run once", () =>
    Effect.gen(function* () {
      let logins: LoginStore.LoginStore["Service"] | undefined;
      const seen: Array<string | null> = [];
      const store = yield* startTestStore((line) => {
        const { use } = JSON.parse(line);
        seen.push(logins!.takeSession(use), logins!.takeRun(use), logins!.takeRun(use));
        return `{"ok":true,"user_name":"ana","password":"${PASSWORD}","code":"123456","until":1}\n`;
      });
      logins = yield* storeAt(store.path);
      const request = {
        run: "run-1",
        login: 3,
        site: "shop.example.com",
        thread: "thread-1",
        target: { tab: "tab-1" },
      };
      const used = yield* logins.use(request);
      expect(Redacted.value(used.password)).toBe(PASSWORD);
      expect(`${JSON.stringify(used)} ${String(used)}`).not.toMatch(/Winter|ana|123456/);
      const sent = JSON.parse(store.lines[0]!);
      expect(sent).toEqual({
        op: "use",
        use: expect.stringMatching(/^[0-9a-f]{64}$/),
        ...request,
      });
      expect(seen).toEqual([null, "run-1", null]);
      expect(logins.takeRun(sent.use)).toBeNull();
    }),
  );

  it.effect("says why the store gave no values, in words of its own", () =>
    Effect.gen(function* () {
      let code = "";
      const store = yield* startTestStore(() => `{"ok":false,"code":"${code}","reason":"No."}\n`);
      const logins = yield* storeAt(store.path);
      for (const [told, tag, reason] of [
        ["no_yes", "LoginUseRefused", "no_yes"],
        ["ended", "LoginUseRefused", "ended"],
        ["other_use", "LoginUseRefused", "other_use"],
        ["unchecked", "LoginStoreError", "unchecked"],
        // What an older store says to a request it doesn't know.
        ["bad_request", "LoginStoreError", "unreachable"],
        ["toString", "LoginStoreError", "unreachable"],
      ] as const) {
        code = told;
        const error = yield* Effect.flip(
          logins.use({ run: "r", login: 3, site: "a.example", thread: "t", target: { tab: "b" } }),
        );
        expect(error).toMatchObject({ _tag: tag, reason });
      }
    }),
  );

  it.effect("writes no value into a log line or a trace, whatever the store answers", () =>
    Effect.gen(function* () {
      const whole = `"user_name":"ana","password":"${PASSWORD}","code":"123456"`;
      const replies = [`{"ok":true,${whole},"until":1}`, `{"ok":true,${whole}}`, `{${whole}`, "{}"];
      const store = yield* startTestStore(() => `${replies.shift()}\n`);
      const logins = yield* storeAt(store.path);
      const target = { tab: "tab-1" };
      while (replies.length > 0) {
        const wrote = yield* recorded(
          logins.use({ run: "run-1", login: 3, site: "a.example", thread: "t", target }),
        );
        expect(wrote).toContain("LoginStore.use");
        for (const value of [PASSWORD, "123456"]) expect(wrote).not.toContain(value);
      }
    }),
  );

  it.effect("tells each login's last use and the Yeses that hold, and ends them", () =>
    Effect.gen(function* () {
      const yes = {
        run: "run-1",
        login: 3,
        site: "shop.example.com",
        thread: "thread-1",
        thread_title: "Sort the orders",
        project: "Garden",
        until: 1_798_559_161,
      };
      const login = { id: 3, name: "Shop", sites: ["shop.example.com"], user_name: "" };
      const last_use = { at: 1_798_559_000, thread_title: "Sort the orders", project: "Garden" };
      const store = yield* startTestStore((line) =>
        line.includes("list")
          ? `${JSON.stringify({ ok: true, logins: [{ ...login, has_code: false, last_use }], yeses: [yes, { ...yes, tab: "tab-1" }] })}\n`
          : '{"ok":true}\n',
      );
      const logins = yield* storeAt(store.path);
      const told = {
        loginId: 3,
        site: "shop.example.com",
        thread: "Sort the orders",
        project: "Garden",
        until: "2026-12-29T15:46:01.000Z",
      };
      expect(yield* logins.list).toMatchObject({
        logins: [
          {
            lastUse: {
              at: "2026-12-29T15:43:20.000Z",
              thread: "Sort the orders",
              project: "Garden",
            },
          },
        ],
        yeses: [told, told],
      });
      expect((yield* logins.held).map(({ thread, tab }) => [thread, tab])).toEqual([
        ["thread-1", undefined],
        ["thread-1", "tab-1"],
      ]);
      yield* logins.endYeses();
      yield* logins.endYeses("thread-1");
      expect(store.lines.slice(2)).toEqual(['{"op":"end"}', '{"op":"end","thread":"thread-1"}']);
    }),
  );

  it.effect("asks the store nothing for a client that no app signed in as", () =>
    Effect.gen(function* () {
      const store = yield* startTestStore(() => '{"ok":true}\n');
      const logins = yield* storeAt(store.path);
      expect(yield* reasonOf(logins.save(save, undefined))).toBe("unconfirmed");
      expect(yield* reasonOf(logins.delete({ id: 1 }, undefined))).toBe("unconfirmed");
      expect(store.lines).toEqual([]);
    }),
  );

  it.effect("fails with a reason and nothing of what was sent or answered", () =>
    Effect.gen(function* () {
      let reply: string | null = null;
      const store = yield* startTestStore(() => reply);
      const logins = yield* storeAt(store.path);
      for (const [text, reason] of [
        ['{"ok":false,"code":"unconfirmed","reason":"No."}\n', "unconfirmed"],
        ['{"ok":false,"code":"invalid_setup_key","reason":"No."}\n', "invalid_setup_key"],
        ['{"ok":false,"code":"unsure","reason":"Maybe."}\n', "no_answer"],
        [`{"ok":false,"code":"${PASSWORD}"}\n`, "unreachable"],
        [`{"ok":"${PASSWORD}"}\n`, "unreachable"],
        [`${PASSWORD}\n`, "unreachable"],
        // It took the line and went away: the change may be there.
        [null, "no_answer"],
      ] as const) {
        reply = text;
        const error = yield* Effect.flip(logins.save(save, PHONE));
        expect(error.reason, String(text)).toBe(reason);
        const told = `${JSON.stringify(error)} ${String(error)} ${error.stack} ${error.message}`;
        for (const secret of [PASSWORD, SETUP_KEY]) expect(told).not.toContain(secret);
      }
      // Nor does a failed save leave its change behind.
      for (const line of store.lines)
        expect(logins.takeSession(JSON.parse(line).change)).toBeNull();
    }),
  );

  it.effect(
    "tells the warden once who asked, or for which run, while it asks, over HTTP with orchestration:read alone",
    () =>
      Effect.gen(function* () {
        let scopes: ReadonlyArray<AuthEnvironmentScope> = ["orchestration:read"];
        let get: ((number: string) => Promise<Response>) | undefined;
        const told: Array<unknown> = [];
        const store = yield* startTestStore(async (line) => {
          const { change, use } = JSON.parse(line);
          const number = change ?? use;
          scopes = ["settings:write"];
          told.push([(await get!(number)).status]);
          scopes = ["orchestration:read"];
          for (const asked of ["cd".repeat(32), number, number]) {
            const response = await get!(asked);
            told.push([response.status, response.ok ? await response.json() : null]);
          }
          return change === undefined
            ? `{"ok":true,"password":"${PASSWORD}","until":1}\n`
            : '{"ok":true,"id":1}\n';
        });
        const logins = yield* storeAt(store.path);
        const routes = HttpApiBuilder.layer(LoginTestApi).pipe(
          Layer.provide(LoginHttp.layer),
          Layer.provide(Layer.succeed(LoginStore.LoginStore, logins)),
          Layer.provide(
            Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
              Effect.suspend(() =>
                effect.pipe(
                  Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                    sessionId: AuthSessionId.make("warden-session"),
                    subject: "warden",
                    method: "bearer-access-token",
                    scopes: new Set(scopes),
                  }),
                ),
              ),
            ),
          ),
          Layer.provide(HttpPlatform.layer),
          Layer.provide(Etag.layerWeak),
          Layer.provide(NodeServices.layer),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));
        let kind = "changes";
        get = (number) => handler(new Request(`http://localhost/api/logins/${kind}/${number}`));
        yield* logins.save(save, PHONE);
        const { change } = JSON.parse(store.lines[0]!);
        expect(told).toEqual([
          [403],
          [404, null],
          [200, { change, session: "phone" }],
          [404, null],
        ]);
        told.length = 0;
        kind = "uses";
        const target = { tab: "tab-1" };
        yield* logins.use({ run: "run-1", login: 1, site: "a.example", thread: "t", target });
        const { use } = JSON.parse(store.lines[1]!);
        expect(told).toEqual([[403], [404, null], [200, { use, run: "run-1" }], [404, null]]);
      }),
  );
});

describe("a save that isn't one", () => {
  it("is refused without the value it held", () => {
    const decode = Schema.decodeUnknownSync(LoginSaveInput);
    for (const input of [
      { name: "Shop", sites: [], userName: "", password: [PASSWORD] },
      { name: 5, sites: [], userName: "", password: PASSWORD, setupKey: SETUP_KEY },
      { name: "Shop", sites: [], userName: "", setupKey: { key: SETUP_KEY } },
    ]) {
      let told = "";
      try {
        decode(input);
      } catch (error) {
        told = String(error);
      }
      expect(told).not.toBe("");
      for (const secret of [PASSWORD, SETUP_KEY]) expect(told).not.toContain(secret);
    }
  });
});

class LoginTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.logins) {}
