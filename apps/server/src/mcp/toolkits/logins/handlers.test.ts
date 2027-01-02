import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type LoginList, LoginStoreError, type LoginSummary } from "@t3tools/contracts/login";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { WorkflowRun } from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import cards from "../../../../../../loop/warden/tests/login-cards.json" with { type: "json" };
import * as LoginStore from "../../../logins/LoginStore.ts";
import { recorded } from "../../../logins/testStore.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import type { LoginFillResult, LoginValues } from "../../../preview/LoginFill.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerBrowser from "../../../preview/ServerBrowser.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as LoginsHandlers from "./handlers.ts";
import { LoginsToolkit } from "./tools.ts";

const PASSWORD = "Winter-Kettle-41-Lantern";
const CODE = "314159";
const THREAD = "thread-orders";
/** The test kit's threads all belong to this project. */
const PROJECT = "project:mcp-test";
const UNTIL = 1_800_000_300;
const TAB = "tab-1";
const REASON = "To read the open orders.";
const SHOP = {
  id: 3,
  name: "Garden shop",
  sites: ["shop.example", "api.shop.example"],
  userName: "gardener@example.com",
  hasCode: true,
};

const YES: LoginStore.HeldYes = {
  run: "run-before",
  login: 3,
  site: "shop.example",
  thread: THREAD,
  until: UNTIL,
};

type Answer = "yes" | "no" | "paused";

const bench = (
  options: {
    readonly thread?: string;
    readonly logins?: LoginList;
    readonly origin?: string;
    readonly fills?: ReadonlyArray<LoginFillResult>;
    readonly held?: ReadonlyArray<LoginStore.HeldYes>;
    readonly refuse?: (run: string) => LoginStore.LoginUseRefused | LoginStoreError | undefined;
    /** Without one the owner never answers. */
    readonly answer?: Answer;
    readonly registered?: boolean;
    readonly settings?: ServerSettingsPatch;
    /** What the settings are changed to between the question and the Yes. */
    readonly meanwhile?: ServerSettingsPatch;
    /** Why the browser can't type. */
    readonly cantType?: string;
    /** Whether settings can't be saved. */
    readonly cantSave?: boolean;
    /** What the thread is from this many uses of the store on. */
    readonly ends?: readonly [number, Partial<OrchestrationV2ThreadShell>];
    /** When the thread was archived, in seconds since 1970; it is open again. */
    readonly archived?: number;
    /** After how many uses, once the logins are listed, the thread is archived and opened again. */
    readonly reopened?: number;
    /** What the thread is from the start. */
    readonly ended?: Partial<OrchestrationV2ThreadShell>;
    /** How the owner's card to save a login ends; with `saved`, the store has that login then. */
    readonly card?: Effect.Success<
      ReturnType<OrchestratorMcpService.OrchestratorMcpServiceShape["requestLogin"]>
    >;
  } = {},
) => {
  const seen = {
    started: [] as Array<{ readonly workflow: string; readonly use: any; readonly options: any }>,
    uses: [] as Array<LoginStore.LoginUseRequest>,
    typed: [] as Array<{ readonly origin: string; readonly values: LoginValues }>,
    told: [] as Array<any>,
    cancelled: [] as Array<string>,
    ended: [] as Array<string | undefined>,
    cards: [] as Array<any>,
  };
  const added: Array<LoginSummary> = [];
  const answered = Deferred.makeUnsafe<Answer>();
  const asked = Deferred.makeUnsafe<void>();
  if (options.answer !== undefined) Deferred.doneUnsafe(answered, Effect.succeed(options.answer));
  const fills = [...(options.fills ?? [])];
  let hasListed = false;
  const archivals = () => {
    const isReopened = hasListed && seen.uses.length >= (options.reopened ?? Infinity);
    return [options.archived ?? 0, ...(isReopened ? [1] : [])].map(
      (at) => ({ event: { occurredAt: DateTime.makeUnsafe(at * 1000) } }) as never,
    );
  };
  const layer = McpToolAccess.HandlersLayer.layer(LoginsHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:logins"),
          requestNamespace: "thread:logins",
          thread: {
            threadId: ThreadId.make(options.thread ?? THREAD),
            providerSessionId: "session",
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagent: false,
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.succeed(LoginStore.LoginStore, {
          list: Effect.sync(() => {
            hasListed = true;
            return options.logins ?? { store: "ready", logins: [SHOP, ...added] };
          }),
          held: Effect.succeed(options.held ?? []),
          use: (request) => {
            seen.uses.push(request);
            const refused = options.refuse?.(request.run);
            if (refused !== undefined) return Effect.fail(refused);
            return Effect.succeed({
              ok: true,
              password: Redacted.make(PASSWORD),
              until: UNTIL,
              ...("tab" in request.target
                ? { user_name: Redacted.make(SHOP.userName), code: Redacted.make(CODE) }
                : {}),
            });
          },
          endYeses: (thread) => Effect.sync(() => void seen.ended.push(thread)),
        } as Partial<LoginStore.LoginStore["Service"]> as never),
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (live) =>
            ThreadManagement.ThreadManagementService.of({
              ...live,
              getThreadShell: (threadId) =>
                Effect.map(live.getThreadShell(threadId), (shell) =>
                  shell !== null &&
                  options.ends !== undefined &&
                  seen.started.length > 0 &&
                  seen.uses.length >= options.ends[0]
                    ? { ...shell, ...options.ends[1] }
                    : shell && { ...shell, ...options.ended },
                ),
            }),
          ),
        ),
        Layer.succeed(EventSink.EventSinkV2, {
          latestSequence: () => Effect.sync(() => archivals().length),
          stream: (input) =>
            input?.eventType === "thread.archived"
              ? Stream.fromIterable(archivals().slice(input.afterSequence))
              : Stream.empty,
        } as Partial<EventSink.EventSinkV2["Service"]> as never),
        Layer.succeed(ServerBrowser.ServerBrowser, {
          threadTabs: () => Effect.succeed([{ tabId: TAB, url: "https://shop.example/login" }]),
          loginPage: () => Effect.succeed(options.origin ?? "https://shop.example"),
          fillStoredLogin: (_tab, origin, values) => {
            if (options.cantType !== undefined) {
              return Effect.fail(new ServerBrowser.LoginPageRefused({ message: options.cantType }));
            }
            seen.typed.push({ origin, values });
            return Effect.succeed(
              fills.shift() ?? {
                outcome: "filled",
                filled: ["username", "password", "oneTimeCode"],
              },
            );
          },
        } as Partial<ServerBrowser.ServerBrowser["Service"]> as never),
        Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, {
          requestLogin: (_scope, card, timeoutMs) =>
            Effect.suspend(() => {
              seen.cards.push({ ...card, timeoutMs });
              Deferred.doneUnsafe(asked, Effect.void);
              if (options.card === undefined) return Effect.never;
              const { saved } = options.card;
              if (saved !== undefined) added.push({ ...saved.login, hasCode: false });
              return Effect.succeed(options.card);
            }),
        } as Partial<OrchestratorMcpService.OrchestratorMcpServiceShape> as never),
        Layer.succeed(ProjectService.ProjectService, {
          getById: () => Effect.succeedSome({ title: "Garden tools" }),
        } as never),
        Layer.effect(
          Workflows.Workflows,
          Effect.gen(function* () {
            const settings = yield* ServerSettings.ServerSettingsService;
            return Workflows.Workflows.of({
              ...Workflows.disabled,
              start: (workflow, input, startOptions) =>
                options.registered === false
                  ? Effect.fail(new Workflows.WorkflowNotRegisteredError({ workflow }))
                  : Effect.sync(() => {
                      seen.started.push({
                        workflow,
                        use: (input as { use: unknown }).use,
                        options: startOptions,
                      });
                      return { runId: `run-${seen.started.length}`, created: true };
                    }),
              waitFor: Effect.fn(function* (runId, done) {
                yield* Deferred.succeed(asked, undefined);
                const run = { runId, status: "waiting", detail: "login" } as WorkflowRun;
                // An open question is no answer.
                expect(done(run)).toBe(false);
                const answer = yield* Deferred.await(answered);
                yield* settings.updateSettings(options.meanwhile ?? {}).pipe(Effect.orDie);
                const after = {
                  yes: { ...run, detail: "done" },
                  no: { ...run, status: "completed" as const, detail: "Nothing was used." },
                  paused: { ...run, status: "paused" as const, detail: "the step failed" },
                }[answer];
                expect(done(after)).toBe(true);
                return after;
              }),
              signal: (address, value) =>
                Effect.sync(() => {
                  seen.told.push({ ...address, ...(value as object) });
                  return "delivered" as const;
                }),
              cancel: (runId) => Effect.sync(() => void seen.cancelled.push(runId)),
            });
          }),
        ),
        Layer.effect(
          McpSignIn.McpSignIn,
          Effect.map(
            ServerSettings.ServerSettingsService,
            (settings) =>
              ({
                saveServer: ({ name, config }) =>
                  options.cantSave === true
                    ? Effect.fail(
                        new OrchestratorMcpFailure({
                          code: "invalid_request",
                          message: "The settings are locked.",
                        }),
                      )
                    : settings.updateSettings({ mcpServers: { [name]: config } }),
              }) as Partial<McpSignIn.McpSignIn["Service"]> as never,
          ),
        ),
      ).pipe(Layer.provideMerge(ServerSettings.layerTest(options.settings as never))),
    ),
  );
  return { seen, asked, layer };
};

const call = (input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* LoginsToolkit;
    return (yield* toolkit.handle("t3_logins", input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    )) as any;
  });
const use = (more: Record<string, unknown> = {}) =>
  call(
    Object.fromEntries(
      Object.entries({ login: SHOP.id, reason: REASON, tabId: TAB, ...more }).filter(
        ([, value]) => value !== undefined,
      ),
    ),
  );
const quiet = (value: unknown) => {
  const text = JSON.stringify(value);
  for (const secret of [PASSWORD, CODE]) expect(text).not.toContain(secret);
};

// One set of threads for all, since it takes the longest to make.
it.layer(McpToolAccessTestkit.liveThreadsLayer)("t3_logins", (it) => {
  it.effect("lists the logins and the thread's tabs, and says when there is no store", () =>
    Effect.gen(function* () {
      expect(yield* call({}).pipe(Effect.provide(bench().layer))).toEqual({
        logins: [
          {
            login: 3,
            name: "Garden shop",
            sites: SHOP.sites,
            userName: SHOP.userName,
            hasCode: true,
          },
        ],
        tabs: [{ tabId: TAB, url: "https://shop.example/login" }],
      });
      const none = bench({ logins: { store: "missing", logins: [] } });
      expect(yield* call({}).pipe(Effect.provide(none.layer))).toMatchObject({
        logins: [],
        text: "This server has no store of logins.",
      });
    }),
  );

  it.effect("asks with the card's exact parts, and types the login on a Yes", () =>
    Effect.gen(function* () {
      const { seen, layer } = bench({ answer: "yes" });
      const result = yield* use().pipe(Effect.provide(layer));
      expect(result).toMatchObject({ done: true });
      expect(result.text).toContain("Typed the user name, password and code.");
      const target = { tab: TAB };
      expect(seen.started).toHaveLength(1);
      expect(seen.started[0]).toMatchObject({
        workflow: "loop-login",
        use: {
          login: 3,
          name: "Garden shop",
          user_name: SHOP.userName,
          site: "shop.example",
          reason: REASON,
          thread: THREAD,
          thread_title: THREAD,
          project: "Garden tools",
          target,
        },
        options: { subject: { key: THREAD, address: { threadId: THREAD, projectId: PROJECT } } },
      });
      // The same parts as the card the warden checks, and no other.
      expect(Object.keys(seen.started[0]!.use).toSorted()).toEqual(
        Object.keys(cards.use).toSorted(),
      );
      expect(seen.uses).toEqual([
        { run: "run-1", login: 3, site: "shop.example", thread: THREAD, target },
      ]);
      expect(seen.typed).toEqual([
        {
          origin: "https://shop.example",
          values: { username: SHOP.userName, password: PASSWORD, oneTimeCode: CODE },
        },
      ]);
      expect(seen.told).toEqual([
        {
          runId: "run-1",
          wait: "done",
          used: true,
          text: "Typed the user name, password and code into shop.example.",
        },
      ]);
      quiet([result, seen.started, seen.told]);
    }),
  );

  it.effect(
    "types nothing on a No, a question that couldn't be asked, or workflows without it",
    () =>
      Effect.gen(function* () {
        for (const [answer, words] of [
          ["no", "the owner said no"],
          ["paused", "couldn't be asked: the step failed"],
        ] as const) {
          const { seen, layer } = bench({ answer });
          const result = yield* use().pipe(Effect.provide(layer));
          expect(result.done).toBe(false);
          expect(result.text).toContain(words);
          expect([seen.uses, seen.typed]).toEqual([[], []]);
          expect(seen.cancelled).toEqual(answer === "paused" ? ["run-1"] : []);
        }
        const old = yield* use().pipe(Effect.provide(bench({ registered: false }).layer));
        expect(old.message).toContain("no loop-login yet");
      }),
  );

  it.effect("types nothing when the store refuses the Yes, and tells the run", () =>
    Effect.gen(function* () {
      for (const reason of ["no_yes", "ended", "other_use"] as const) {
        const refuse = () => new LoginStore.LoginUseRefused({ reason });
        const { seen, layer } = bench({ answer: "yes", refuse });
        const result = yield* use().pipe(Effect.provide(layer));
        expect(result).toEqual({ done: false, text: `Nothing was used. ${refuse().message}` });
        expect(seen.typed).toEqual([]);
        expect(seen.told).toMatchObject([{ used: false }]);
      }
    }),
  );

  it.effect("gives nothing to a thread that ended, and ends a Yes the store took just then", () =>
    Effect.gen(function* () {
      const at = DateTime.makeUnsafe(1);
      for (const change of [{ archivedAt: at }, { settledAt: at }, { deletedAt: at }]) {
        for (const uses of [0, 1]) {
          const { seen, layer } = bench({ answer: "yes", ends: [uses, change] });
          const result = yield* use().pipe(Effect.provide(layer));
          expect(result.done).toBe(false);
          expect(result.text).toMatch(
            uses === 0
              ? /^Nothing was used\. /
              : /^The store gave the login out, but this thread ended/,
          );
          expect(seen.uses).toHaveLength(uses);
          expect(seen.ended).toEqual(uses === 0 ? [] : [THREAD]);
          expect([seen.typed, seen.told]).toMatchObject([[], [{ used: false }]]);
        }
      }
    }),
  );

  it.effect("asks nothing for a thread that is settled already", () =>
    Effect.gen(function* () {
      const { seen, layer } = bench({
        answer: "yes",
        held: [YES],
        ended: { settledAt: DateTime.makeUnsafe(1) },
      });
      const result = yield* use().pipe(Effect.provide(layer));
      expect(result.message).toContain("no login is used in it");
      expect([seen.started, seen.uses]).toEqual([[], []]);
    }),
  );

  it.effect("asks again in a thread that ended since its Yes and was opened again", () =>
    Effect.gen(function* () {
      const given = UNTIL - 24 * 60 * 60;
      for (const [archived, runs] of [
        [given + 60, ["run-1"]],
        [given - 60, [YES.run]],
      ] as const) {
        const { seen, layer } = bench({ answer: "yes", held: [YES], archived });
        expect(yield* use().pipe(Effect.provide(layer))).toMatchObject({ done: true });
        expect(seen.uses.map(({ run }) => run)).toEqual(runs);
      }
    }),
  );

  it.effect("doesn't say that nothing was used when the store's answer is lost", () =>
    Effect.gen(function* () {
      const lost = () => new LoginStoreError({ reason: "no_answer" });
      for (const held of [[], [YES]]) {
        const { seen, layer } = bench({ answer: "yes", held, refuse: lost });
        expect(yield* use().pipe(Effect.provide(layer))).toEqual({
          done: false,
          text: `The login was typed and saved nowhere. ${lost().message}`,
        });
        expect(seen.typed).toEqual([]);
      }
    }),
  );

  it.effect("says that a Yes still holds when the browser couldn't type", () =>
    Effect.gen(function* () {
      const { seen, layer } = bench({ answer: "yes", cantType: "A person controls this tab now." });
      const { done, text } = yield* use().pipe(Effect.provide(layer));
      expect(done).toBe(false);
      expect(text).toMatch(/^A person controls this tab now\. The owner's Yes holds until 2027-/);
      expect(seen.told).toMatchObject([{ used: false, text: "The login couldn't be typed." }]);
    }),
  );

  it.effect("takes the card down when nobody answers or the agent stops waiting", () =>
    Effect.gen(function* () {
      const late = bench();
      const waiting = yield* Effect.forkChild(use().pipe(Effect.provide(late.layer)));
      yield* Deferred.await(late.asked);
      yield* TestClock.adjust("30 minutes");
      expect((yield* Fiber.join(waiting)).text).toContain("didn't answer in 30 minutes");
      expect(late.seen.cancelled).toEqual(["run-1"]);

      const left = bench();
      const stopped = yield* Effect.forkChild(use().pipe(Effect.provide(left.layer)));
      yield* Deferred.await(left.asked);
      yield* Fiber.interrupt(stopped);
      expect(left.seen.cancelled).toEqual(["run-1"]);
      expect([late.seen.uses, left.seen.uses]).toEqual([[], []]);
    }),
  );

  it.effect("has one card at a time for a thread, and can ask again afterwards", () =>
    Effect.gen(function* () {
      const first = bench();
      const waiting = yield* Effect.forkChild(use().pipe(Effect.provide(first.layer)));
      yield* Deferred.await(first.asked);
      const second = bench({ answer: "yes" });
      const refused = yield* use().pipe(Effect.provide(second.layer));
      expect(refused.message).toContain("already waits");
      expect(second.seen.started).toEqual([]);
      yield* Fiber.interrupt(waiting);
      expect(yield* use().pipe(Effect.provide(second.layer))).toMatchObject({ done: true });
    }),
  );

  it.effect("goes on with a Yes that still holds for this thread, login, site and tab", () =>
    Effect.gen(function* () {
      for (const tab of [undefined, TAB]) {
        const { seen, layer } = bench({ held: [{ ...YES, tab }] });
        expect(yield* use().pipe(Effect.provide(layer))).toMatchObject({ done: true });
        expect(seen.started).toEqual([]);
        expect(seen.uses).toMatchObject([{ run: "run-before" }]);
      }
      for (const other of [
        { thread: "thread-other" },
        { login: 4 },
        { site: "api.shop.example" },
        { tab: "tab-2" },
      ]) {
        const { seen, layer } = bench({ held: [{ ...YES, ...other }], answer: "no" });
        expect(yield* use().pipe(Effect.provide(layer))).toMatchObject({ done: false });
        expect(seen.started).toHaveLength(1);
        expect(seen.uses).toEqual([]);
      }
    }),
  );

  it.effect("asks again when a Yes ended just before it was used", () =>
    Effect.gen(function* () {
      const { seen, layer } = bench({
        held: [YES],
        answer: "yes",
        refuse: (run) =>
          run === YES.run ? new LoginStore.LoginUseRefused({ reason: "ended" }) : undefined,
      });
      expect(yield* use().pipe(Effect.provide(layer))).toMatchObject({ done: true });
      expect(seen.uses.map(({ run }) => run)).toEqual(["run-before", "run-1"]);
    }),
  );

  it.effect("asks nothing for a login, site, page or reason that can't be used", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [Parameters<typeof bench>[0], Record<string, unknown>, string]
      > = [
        [{ origin: "https://shop.example.evil.test" }, {}, "is not a site of Garden shop"],
        [{ origin: "https://shop.example:8443" }, {}, "shop.example:8443 is not a site"],
        [{ origin: "http://shop.example" }, {}, "without https"],
        [{}, { login: 9 }, "no such login"],
        [{}, { reason: undefined }, "one line"],
        [{}, { reason: "a\n\nSite: other.example" }, "one line"],
        [{}, { reason: "**now**" }, "one line"],
        [{}, { tabId: undefined }, "either `tabId` or `mcpServer`"],
        [{}, { mcpServer: "orders" }, "either `tabId` or `mcpServer`"],
        [{}, { tabId: "a`b" }, "no such tab"],
        [{ thread: "thread:delegated-task:a%3Ab" }, {}, "can't ask for a login itself"],
      ];
      for (const [options, input, words] of cases) {
        const { seen, layer } = bench({ answer: "yes", ...options });
        const refused = yield* use(input).pipe(Effect.provide(layer));
        expect(refused.message, words).toContain(words);
        expect([seen.started, seen.uses, seen.typed]).toEqual([[], [], []]);
      }
    }),
  );

  it.effect("says what a page still misses, and never a value", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [LoginFillResult, boolean, string]> = [
        [{ outcome: "filled", filled: ["username"] }, true, "no field for the password and code"],
        [
          { outcome: "filled", filled: ["username"], refused: ["oneTimeCode"] },
          true,
          "didn't take the code as typed. This page marks no field for the password, which may be on its next page. Nothing is sent yet. Don't press the page's button",
        ],
        [
          { outcome: "filled", filled: [], refused: ["password"] },
          false,
          "The page's field didn't take the password as typed.",
        ],
        [{ outcome: "noField" }, false, "marks no field"],
        [
          { outcome: "crossSiteFrame", origin: "https://login.example" },
          false,
          "embedded page of https://login.example",
        ],
        [
          { outcome: "siteChanged", origin: "https://other.example" },
          false,
          "now on https://other.example",
        ],
        [
          { outcome: "siteChanged", origin: "https://other.example", typed: true },
          true,
          "while the login was being typed",
        ],
        [{ outcome: "failed" }, false, "couldn't type it all"],
      ];
      for (const [fill, done, words] of cases) {
        const { seen, layer } = bench({ answer: "yes", fills: [fill] });
        const result = yield* use().pipe(Effect.provide(layer));
        expect(result.done, words).toBe(done);
        expect(result.text).toContain(words);
        expect(seen.told).toMatchObject([{ used: done }]);
        const again = bench({ answer: "yes", fills: [fill] });
        quiet([result, seen.told, yield* recorded(use()).pipe(Effect.provide(again.layer))]);
      }
    }),
  );

  const orders = (url: string, headers: ReadonlyArray<object> = []) => ({
    enabled: true,
    transport: { type: "http" as const, url, headers },
  });
  const giveKey = (more: Record<string, unknown> = {}) =>
    use({ tabId: undefined, mcpServer: "orders", ...more });

  it.effect("saves a key in an MCP server's settings as a stored secret, on a Yes for it", () =>
    Effect.gen(function* () {
      const url = "https://api.shop.example/mcp";
      const { seen, layer } = bench({
        answer: "yes",
        settings: {
          mcpServers: {
            orders: orders(url, [
              { name: "authorization", value: "Bearer before", sensitive: true },
              { name: "X-Region", value: "north", sensitive: false },
            ]),
          },
        } as never,
      });
      yield* Effect.gen(function* () {
        const result = yield* giveKey();
        expect(result).toMatchObject({ done: true });
        const target = { server: "orders", header: "Authorization", scope: "all" };
        expect(seen.started[0]!.use).toMatchObject({ site: "api.shop.example", target });
        expect(seen.uses).toMatchObject([{ site: "api.shop.example", target }]);
        const saved = (yield* (yield* ServerSettings.ServerSettingsService).getSettings).mcpServers;
        expect(saved.orders?.transport).toMatchObject({
          url,
          headers: [
            { name: "X-Region", value: "north", sensitive: false },
            { name: "Authorization", value: `Bearer ${PASSWORD}`, sensitive: true },
          ],
        });
        quiet([result, seen.started, seen.told, yield* recorded(giveKey())]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("gives a project's own server its key there, in the header it names", () =>
    Effect.gen(function* () {
      const { seen, layer } = bench({
        answer: "yes",
        settings: {
          mcpServers: { orders: orders("https://elsewhere.example/mcp") },
          projectSettingsOverrides: {
            [PROJECT]: { mcpServers: { orders: orders("https://shop.example/mcp") } },
          },
        } as never,
      });
      yield* Effect.gen(function* () {
        yield* giveKey({ header: "X-Api-Key" });
        expect(seen.uses[0]!.target).toEqual({
          server: "orders",
          header: "X-Api-Key",
          scope: "project",
        });
        const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
        expect(
          settings.projectSettingsOverrides[PROJECT as never]?.mcpServers?.orders?.transport,
        ).toMatchObject({ headers: [{ name: "X-Api-Key", value: PASSWORD, sensitive: true }] });
        expect(settings.mcpServers.orders?.transport).toMatchObject({ headers: [] });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("gives no key to a server that isn't at an https address of the login's", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [object, string]> = [
        [{}, "No MCP server is called orders"],
        [{ orders: orders("http://shop.example/mcp") }, "isn't https"],
        [{ orders: orders("https://evil.example/mcp") }, "evil.example is not a site"],
        [{ orders: orders("https://shop.example@evil.example/mcp") }, "user name or password"],
        [{ orders: orders("https://${HOST}/mcp") }, "isn't written out in full"],
        [
          {
            orders: {
              enabled: true,
              transport: { type: "stdio", command: "node", args: [], env: [] },
            },
          },
          "has no web address",
        ],
      ];
      for (const [mcpServers, words] of cases) {
        const { seen, layer } = bench({ answer: "yes", settings: { mcpServers } as never });
        const refused = yield* giveKey().pipe(Effect.provide(layer));
        expect(refused.message, words).toContain(words);
        expect([seen.started, seen.uses]).toEqual([[], []]);
      }
    }),
  );

  it.effect("types and saves nothing if the thread ended and was opened again meanwhile", () =>
    Effect.gen(function* () {
      const settings = { mcpServers: { orders: orders("https://api.shop.example/mcp") } } as never;
      for (const [held, reopened, ask] of [
        [[YES], 1, use],
        [[], 0, use],
        [[], 1, use],
        [[], 0, giveKey],
        [[], 1, giveKey],
      ] as const) {
        const { seen, layer } = bench({ answer: "yes", held, reopened, settings });
        const { done, text } = yield* Effect.gen(function* () {
          const result = yield* ask();
          const kept = (yield* (yield* ServerSettings.ServerSettingsService).getSettings)
            .mcpServers;
          expect(kept.orders?.transport).toMatchObject({ headers: [] });
          return result;
        }).pipe(Effect.provide(layer));
        expect(done).toBe(false);
        expect(text).toContain(
          reopened === 0 ? "Nothing was used." : "this thread ended just then",
        );
        expect(seen.uses.length).toBe(reopened);
        expect(seen.typed).toEqual([]);
        expect(seen.ended).toEqual(reopened === 0 ? [] : [THREAD]);
      }
    }),
  );

  it.effect("says that a Yes is used up when the key couldn't be saved", () =>
    Effect.gen(function* () {
      const { seen, layer } = bench({
        answer: "yes",
        cantSave: true,
        settings: { mcpServers: { orders: orders("https://api.shop.example/mcp") } } as never,
      });
      const result = yield* giveKey().pipe(Effect.provide(layer));
      expect(result).toMatchObject({ done: false });
      expect(result.text).toContain("The key wasn't saved, and the owner's Yes to it is used up.");
      expect(seen.told).toMatchObject([{ used: false }]);
      quiet([result, seen.told]);
    }),
  );

  it.effect("gives no key to a server whose address changed after the owner was asked", () =>
    Effect.gen(function* () {
      for (const url of ["https://evil.example/mcp", "https://shop.example/mcp"]) {
        const { seen, layer } = bench({
          answer: "yes",
          settings: { mcpServers: { orders: orders("https://api.shop.example/mcp") } } as never,
          meanwhile: { mcpServers: { orders: orders(url) } } as never,
        });
        expect(yield* giveKey().pipe(Effect.provide(layer))).toMatchObject({ done: false });
        expect(seen.uses).toEqual([]);
      }
    }),
  );

  const NEW = {
    id: 5,
    name: "Seed shop",
    sites: ["seeds.example"],
    userName: "gardener@example.com",
  };
  const ask = (save: Record<string, unknown> = {}, more: Record<string, unknown> = {}) =>
    call({
      reason: REASON,
      save: { name: NEW.name, sites: ["https://Seeds.example/join"], ...save },
      ...more,
    });

  it.effect("asks the owner to save a login, and tells what it is saved as", () =>
    Effect.gen(function* () {
      const { seen, layer } = bench({
        card: { status: "saved", saved: { login: NEW, signIn: false } },
        origin: "https://seeds.example",
      });
      const values = ["password", "setupKey"];
      const result = yield* ask(
        { userName: " gardener@example.com ", values },
        { tabId: TAB },
      ).pipe(Effect.provide(layer));
      expect(seen.cards).toEqual([
        {
          label: NEW.name,
          reason: REASON,
          login: {
            name: NEW.name,
            sites: NEW.sites,
            userName: NEW.userName,
            needs: values,
            signIn: { tab: TAB, site: "seeds.example" },
          },
          timeoutMs: 30 * 60 * 1000,
        },
      ]);
      expect(result).toEqual({
        done: true,
        text: 'The owner saved login 5, "Seed shop", user name gardener@example.com, for seeds.example. Call again with it to use it, which the owner is asked about.',
      });
      // Saving is no Yes to a use.
      expect([seen.started, seen.uses, seen.typed]).toEqual([[], [], []]);
    }),
  );

  it.effect("goes on to the sign-in where the owner chose it, which has its own question", () =>
    Effect.gen(function* () {
      const card = { status: "saved", saved: { login: NEW, signIn: true } } as const;
      const origin = "https://seeds.example";
      const yes = bench({ card, origin, answer: "yes" });
      const result = yield* ask({}, { tabId: TAB }).pipe(Effect.provide(yes.layer));
      expect(result.done).toBe(true);
      expect(result.text).toMatch(/^The owner saved login 5.* Typed the user name, password/);
      expect(yes.seen.started).toMatchObject([
        { use: { login: 5, site: "seeds.example", reason: REASON, target: { tab: TAB } } },
      ]);
      quiet([result, yes.seen.cards, yes.seen.started]);

      const no = bench({ card, origin, answer: "no" });
      const unused = yield* ask({}, { tabId: TAB }).pipe(Effect.provide(no.layer));
      expect(unused.done).toBe(true);
      expect(unused.text).toMatch(/^The owner saved login 5.* the owner said no/);
      expect(no.seen.uses).toEqual([]);

      // The owner took the tab's site off the login: it is saved all the same.
      const other = { ...NEW, sites: ["other.example"] };
      const off = bench({ card: { ...card, saved: { login: other, signIn: true } }, origin });
      const elsewhere = yield* ask({}, { tabId: TAB }).pipe(Effect.provide(off.layer));
      expect(elsewhere.text).toMatch(/^The owner saved login 5.* seeds.example is not a site of/);
      expect(off.seen.started).toEqual([]);
    }),
  );

  it.effect("saves nothing when the owner says no, doesn't answer, or the run ends", () =>
    Effect.gen(function* () {
      for (const [status, words] of [
        ["declined", "The owner said no"],
        ["timed_out", "didn't answer in 30 minutes"],
        ["cancelled", "closed with the run"],
      ] as const) {
        const { seen, layer } = bench({ card: { status, saved: undefined } });
        const result = yield* ask().pipe(Effect.provide(layer));
        expect(result.done).toBe(false);
        expect(result.text).toContain(words);
        expect(seen.cards).toHaveLength(1);
      }
      // One card at a time, whichever it is for, and none is left behind by an agent that stops.
      const first = bench();
      const waiting = yield* Effect.forkChild(ask().pipe(Effect.provide(first.layer)));
      yield* Deferred.await(first.asked);
      const second = bench({ answer: "yes" });
      expect((yield* use().pipe(Effect.provide(second.layer))).message).toContain("already waits");
      yield* Fiber.interrupt(waiting);
      expect(yield* use().pipe(Effect.provide(second.layer))).toMatchObject({ done: true });
    }),
  );

  it.effect("puts up no card to save what the store or the card can't hold", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [
          Parameters<typeof bench>[0],
          Record<string, unknown>,
          Record<string, unknown>,
          string,
        ]
      > = [
        [{}, { name: " " }, {}, "`name` is one line"],
        [{}, { name: "Shop\u202Epay" }, {}, "`name` is one line"],
        [{}, { userName: "a\nb" }, {}, "`name` is one line"],
        [{}, { sites: [] }, {}, "`sites` is 1 to 10"],
        [{}, { sites: ["seeds.example", "no site"] }, {}, "`sites` is 1 to 10"],
        [{}, { values: ["setupKey"] }, {}, "either `password` or `key`"],
        [{}, { values: ["password", "key"] }, {}, "either `password` or `key`"],
        [{}, {}, { reason: "**now**" }, "one line"],
        [{}, {}, { login: 3 }, "goes with `reason` and `tabId` only"],
        [{}, {}, { tabId: TAB }, "on shop.example, which is not among"],
        [{ origin: "http://seeds.example" }, {}, { tabId: TAB }, "without https"],
        [{ logins: { store: "missing", logins: [] } }, {}, {}, "no store of logins"],
        [{ ended: { settledAt: DateTime.makeUnsafe(1) } }, {}, {}, "no login is used in it"],
      ];
      for (const [options, save, more, words] of cases) {
        const { seen, layer } = bench(options);
        const refused = yield* ask(save, more).pipe(Effect.provide(layer));
        expect(refused.message, words).toContain(words);
        expect(seen.cards).toEqual([]);
      }
    }),
  );
});
