import type { McpServerName } from "@t3tools/contracts/agentTools";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LoginSummary } from "@t3tools/contracts/login";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { WorkflowReferenceKind } from "@t3tools/contracts/workflow";
import { loginShown, showsAsWritten } from "@t3tools/shared/logins";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as LoginStore from "../../../logins/LoginStore.ts";
import { endedAfter, endedSince, threadEnded } from "../../../logins/LoginYeses.ts";
import { EventSinkV2 } from "../../../orchestration-v2/EventSink.ts";
import type { LoginFieldKind } from "../../../preview/LoginFill.ts";
import * as LoginFill from "../../../preview/LoginFill.ts";
import * as ServerBrowser from "../../../preview/ServerBrowser.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { hostAssignmentKey } from "../../PreviewAutomationBroker.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { DEFAULT_HEADER, keyServer, saveKey } from "./mcpKey.ts";
import { saveLogin, type SaveRequest } from "./saveLogin.ts";
import { LoginsToolkit } from "./tools.ts";

/** The loop's workflow that asks the owner, and its wait for how a Yes went. */
const LOGIN_WORKFLOW = "loop-login";
const DONE = "done";
/** Well within an agent's own limit on a call. The card goes when the wait ends. */
const OWNER_HAS = "30 minutes";
const REASON_LIMIT = 300;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const refused = (error: { readonly message: string }) => invalid(error.message);

/** What came of a use: the agent's words, and the owner's on the run. */
interface Outcome {
  readonly done: boolean;
  readonly text: string;
  readonly owner: string;
}
const nothing = (text: string, owner = text): Outcome => ({ done: false, text, owner });
const told = ({ done, text }: Outcome) => ({ done, text });

const FIELD_NAMES: Record<LoginFieldKind, string> = {
  username: "user name",
  password: "password",
  oneTimeCode: "code",
};
const listed = (kinds: ReadonlyArray<LoginFieldKind>) => {
  const names = kinds.map((kind) => FIELD_NAMES[kind]);
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
};
const TAKE_OVER = "The owner can take over the tab and do it by hand.";

const holdsUntil = (until: number) =>
  `The owner's Yes holds until ${DateTime.formatIso(DateTime.makeUnsafe(until * 1000))}: call again with this tab and no new question is asked.`;

/** Tells what a fill did, and what is still missing. Nothing here has a value to tell. */
const fillOutcome = (
  result: LoginFill.LoginFillResult,
  sent: ReadonlyArray<LoginFieldKind>,
  site: string,
  until: number,
): Outcome => {
  const again = holdsUntil(until);
  switch (result.outcome) {
    case "filled": {
      const refusedKinds = result.refused ?? [];
      const missing = sent.filter(
        (kind) => !result.filled.includes(kind) && !refusedKinds.includes(kind),
      );
      const parts = [
        ...(result.filled.length === 0 ? [] : [`Typed the ${listed(result.filled)}.`]),
        ...(refusedKinds.length === 0
          ? []
          : [`The page's field didn't take the ${listed(refusedKinds)} as typed.`]),
        ...(missing.length === 0
          ? []
          : [
              `This page marks no field for the ${listed(missing)}, which may be on its next page.`,
            ]),
        refusedKinds.length === 0
          ? "Nothing is sent yet: press the page's own button, which preview_snapshot shows."
          : "Nothing is sent yet. Don't press the page's button while that is missing.",
        `If the next page asks for more, call again. ${again}`,
        `Scripts, copying and dragging are off in this page; they work again on a page loaded after it. If the site wants anything else, ${TAKE_OVER.charAt(0).toLowerCase()}${TAKE_OVER.slice(1)}`,
      ];
      return {
        done: result.filled.length > 0,
        text: parts.join(" "),
        owner:
          result.filled.length > 0
            ? `Typed the ${listed(result.filled)} into ${site}.`
            : `Nothing was typed: ${site} didn't take it.`,
      };
    }
    case "noField":
      return nothing(
        `Nothing was typed: this page marks no field for a user name, password or code. Open the site's sign-in or sign-up form first. ${again} ${TAKE_OVER}`,
        "Nothing was typed: the page has no sign-in field.",
      );
    case "crossSiteFrame":
      return nothing(
        `Nothing was typed: the sign-in form is an embedded page of ${result.origin || "another site"}, and logins go only into a page of their own site. ${TAKE_OVER}`,
        "Nothing was typed: the form is an embedded page of another site.",
      );
    case "siteChanged":
      return result.typed === true
        ? {
            done: true,
            text: `The page went to ${result.origin || "another page"} while the login was being typed. Look at the tab with preview_snapshot. ${again}`,
            owner: `Typed part of the login into ${site}, which then went on to another page.`,
          }
        : nothing(
            `Nothing was typed: the tab is now on ${result.origin || "another page"}. Go back to ${site} first. ${again}`,
            "Nothing was typed: the tab had gone to another site.",
          );
    case "failed":
      return {
        done: false,
        text: `The browser couldn't type it all. Look at the tab with preview_snapshot. ${again}`,
        owner: "The browser couldn't type it all.",
      };
  }
};

/** Threads with a login card open. One card each: an agent can't pile them up. */
const asking = new Set<string>();
const oneCard = <A, E, R>(threadId: ThreadId, card: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.suspend(() =>
      asking.has(threadId)
        ? invalid("This thread already waits for the owner's answer about a login.")
        : Effect.succeed(asking.add(threadId)),
    ),
    () => card,
    () => Effect.sync(() => asking.delete(threadId)),
  );

interface Asker {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectId: ProjectId;
  readonly project: string;
  /** The thread's last event as the agent asked. An end after it stops every use of this call. */
  readonly since: number;
}

/** The parts of the card that are the same for a tab and a key, in what it can show. */
const cardParts = (login: LoginSummary, site: string, reason: string, asker: Asker) => ({
  login: login.id,
  name: loginShown(login.name),
  user_name: login.userName === "" ? "" : loginShown(login.userName),
  site,
  reason,
  thread: asker.threadId,
  thread_title: loginShown(asker.title),
  project: loginShown(asker.project),
});

type CardUse = ReturnType<typeof cardParts> & { readonly target: LoginStore.LoginTarget };

/** The question and what follows it. `restore` marks the one part an interrupt may end. */
const askedOwner = Effect.fn("logins.askedOwner")(function* <R>(
  { threadId, projectId }: Asker,
  use: CardUse,
  act: (run: string) => Effect.Effect<Outcome, OrchestratorMcpFailure, R>,
  restore: <A, E, R2>(effect: Effect.Effect<A, E, R2>) => Effect.Effect<A, E, R2>,
) {
  const workflows = yield* Workflows.Workflows;
  const key = yield* Effect.sync(SecureRandom.uuidV4Unsafe);
  const { runId } = yield* workflows
    .start(
      LOGIN_WORKFLOW,
      { use },
      {
        idempotencyKey: `loop/logins/${threadId}/${key}`,
        subject: {
          kind: WorkflowReferenceKind.thread,
          key: threadId,
          address: { threadId, projectId },
          title: "",
        },
      },
    )
    .pipe(
      Effect.mapError((error) =>
        error._tag === "WorkflowNotRegisteredError"
          ? invalid(
              `This server's workflows have no ${LOGIN_WORKFLOW} yet, so the owner can't be asked. The owner needs to update them.`,
            )
          : refused(error),
      ),
    );
  const tell = (used: boolean, text: string) =>
    workflows.signal({ runId, wait: DONE }, { used, text }, { id: DONE }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not tell a login's run how it went", {
          runId,
          error: error.message,
        }),
      ),
    );
  // Cancelled, wherever the run is: a card nobody waits for would take a Yes for nothing.
  const giveUp = workflows
    .cancel(runId, "The agent no longer waits for the login")
    .pipe(Effect.ignore);
  const run = yield* restore(
    workflows
      .waitFor(
        runId,
        ({ status, detail }) => status !== "running" && (status !== "waiting" || detail === DONE),
      )
      .pipe(Effect.timeoutOption(OWNER_HAS)),
  ).pipe(Effect.onInterrupt(() => giveUp));
  if (Option.isNone(run)) {
    yield* giveUp;
    return nothing(
      "The owner didn't answer in 30 minutes, so the card is gone and nothing was used. Go on with other work, and ask again when the owner is there.",
    );
  }
  if (run.value.status === "paused") {
    yield* giveUp;
    return nothing(`The owner couldn't be asked: ${run.value.detail ?? "a step failed"}`);
  }
  if (run.value.status !== "waiting") {
    return nothing(
      "Nothing was used: the owner said no, or the question ended. Don't ask for the same again unless they tell you to.",
    );
  }
  // Told whatever happens: the run waits for it, and the store may have given the login out.
  const outcome = yield* act(runId).pipe(
    Effect.catch((error) => Effect.succeed(nothing(`Nothing was used. ${error.message}`))),
    Effect.onError(() => tell(false, "It isn't known whether the login was used.")),
  );
  yield* tell(outcome.done, outcome.owner);
  return outcome;
});

/**
 * Asks the owner and, on a Yes, does `act` with the run that has it. However this ends, the card and
 * its run end with it, so no Yes is left for nobody.
 */
const askOwner = Effect.fn("logins.askOwner")(function* <R>(
  asker: Asker,
  use: CardUse,
  act: (run: string) => Effect.Effect<Outcome, OrchestratorMcpFailure, R>,
) {
  return yield* Effect.uninterruptibleMask((restore) =>
    oneCard(asker.threadId, askedOwner(asker, use, act, restore)),
  );
});

const ended = () =>
  invalid(
    "This thread was settled, archived or deleted, so no login is used in it. If it goes on, ask again.",
  );
const goesOn = Effect.fn("logins.goesOn")(function* ({ threadId, since }: Asker) {
  const { caller } = yield* readCaller();
  if (caller === undefined || threadEnded(caller)) return yield* ended();
  // It may be open again. What can't be looked up counts as ended.
  if (yield* endedAfter(threadId, since).pipe(Effect.orElseSucceed(() => true))) {
    return yield* ended();
  }
});

/**
 * Has the store give a login out for a thread that goes on, and does `act` with its values.
 * `LoginYeses` ends the Yeses it finds as a thread ends; one the store takes just then may come too
 * late for it, so it is ended here. Once the store is asked, no answer here says that nothing was used.
 */
const useWhileOpen = Effect.fn("logins.useWhileOpen")(function* <R>(
  asker: Asker,
  request: LoginStore.LoginUseRequest,
  act: (values: LoginStore.UsedLogin) => Effect.Effect<Outcome, never, R>,
) {
  const store = yield* LoginStore.LoginStore;
  yield* goesOn(asker);
  const endYes = store
    .endYeses(request.thread)
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not end a thread's logins", { reason: error.reason }),
      ),
    );
  return yield* store.use(request).pipe(
    Effect.flatMap((values) =>
      goesOn(asker).pipe(
        Effect.matchEffect({
          onFailure: () =>
            Effect.as(
              endYes,
              nothing(
                "The store gave the login out, but this thread ended just then, so it was typed and saved nowhere. The owner's Yes ended with the thread.",
                "The thread ended just then, so the login was typed and saved nowhere.",
              ),
            ),
          onSuccess: () => act(values),
        }),
      ),
    ),
    Effect.catchTags({
      LoginStoreError: ({ message }) =>
        Effect.succeed(nothing(`The login was typed and saved nowhere. ${message}`)),
    }),
  );
});

const REASON_RULE =
  "`reason` is one line of at most 300 characters, in plain letters, digits and these signs: . , : # / ( ) + @ = ' & - _ (the last only inside a word).";

/** Who asks for which login, and why, once each part is known to fit the card. */
interface Asked {
  readonly asker: Asker;
  readonly login: LoginSummary;
  readonly reason: string;
}
const notSaved = (site: string, { name, sites }: LoginSummary) =>
  invalid(`${site} is not a site of ${name}, which is for ${sites.join(", ")}.`);

const giveKey = Effect.fn("logins.giveKey")(function* (
  { asker, login, reason }: Asked,
  name: McpServerName,
  header = DEFAULT_HEADER,
) {
  const { threadId, projectId } = asker;
  if (!/^[A-Za-z0-9-]{1,64}$/.test(header)) {
    return yield* invalid("`header` is a header's name: letters, digits and dashes.");
  }
  if (!showsAsWritten(name)) {
    return yield* invalid("That MCP server's name can't be shown on the owner's card.");
  }
  const settings = yield* Settings.ServerSettingsService;
  const find = settings.getSettings.pipe(
    Effect.mapError(unavailable),
    Effect.map((current) => keyServer(current, projectId, name)),
    Effect.flatMap((found) =>
      typeof found === "string"
        ? Effect.fail(invalid(found))
        : login.sites.includes(found.site)
          ? Effect.succeed(found)
          : Effect.fail(notSaved(found.site, login)),
    ),
  );
  const { site, scope } = yield* find;
  const target = { server: name, header, scope };
  const same = find.pipe(
    Effect.filterOrFail(
      (found) => found.site === site && found.scope === scope,
      () => invalid(`${name} was changed after the owner was asked. Ask again.`),
    ),
  );
  return yield* askOwner(
    asker,
    { ...cardParts(login, site, reason, asker), target },
    Effect.fn("logins.saveKeyOnYes")(function* (run) {
      yield* same;
      return yield* useWhileOpen(
        asker,
        { run, login: login.id, site, thread: threadId, target },
        // Read again: the store takes a moment, and what is saved is the whole entry.
        ({ password }) =>
          same.pipe(
            Effect.flatMap((found) =>
              saveKey(found, { threadId, projectId, name, header, key: password }),
            ),
            Effect.as({
              done: true,
              text: `Saved the key as ${header} of ${name}. An agent's next session has it.`,
              owner: `Saved the key in the settings of ${name}.`,
            }),
            Effect.catch((error) =>
              Effect.succeed(
                nothing(
                  `The key wasn't saved, and the owner's Yes to it is used up. ${error.message}`,
                  `The key wasn't saved in the settings of ${name}.`,
                ),
              ),
            ),
          ),
      ).pipe(Effect.catchTags({ LoginUseRefused: (error) => Effect.fail(refused(error)) }));
    }),
  );
});

interface AgentTab {
  readonly threadId: ThreadId;
  readonly tabId: string;
  readonly agentSessionId: string;
}

/** The page of a tab as one a login may be typed into. */
const loginPage = Effect.fn("logins.loginPage")(function* (at: AgentTab) {
  const { tabId: tab } = at;
  if (!showsAsWritten(tab) || tab.includes(" ")) return yield* invalid("There is no such tab.");
  const browser = yield* ServerBrowser.ServerBrowser;
  const origin = yield* browser.loginPage(at).pipe(Effect.mapError(refused));
  const { protocol, hostname, host: site } = new URL(origin);
  if (protocol !== "https:" && !isLoopbackHost(hostname)) {
    return yield* invalid(`${site} is open without https, so no login is typed there.`);
  }
  return { origin, site };
});

const signIn = Effect.fn("logins.signIn")(function* (
  { asker, login, reason }: Asked,
  at: AgentTab,
) {
  const { threadId, tabId: tab } = at;
  const browser = yield* ServerBrowser.ServerBrowser;
  const store = yield* LoginStore.LoginStore;
  const { origin, site } = yield* loginPage(at);
  if (!login.sites.includes(site)) return yield* notSaved(site, login);
  const target = { tab };
  const type = (run: string) =>
    useWhileOpen(asker, { run, login: login.id, site, thread: threadId, target }, (values) => {
      const username = values.user_name && Redacted.value(values.user_name);
      const code = values.code && Redacted.value(values.code);
      const sent: LoginFill.LoginValues = {
        ...(username ? { username } : {}),
        password: Redacted.value(values.password),
        ...(code ? { oneTimeCode: code } : {}),
      };
      const kinds = (["username", "password", "oneTimeCode"] as const).filter(
        (kind) => sent[kind] !== undefined,
      );
      return browser.fillStoredLogin(at, origin, sent).pipe(
        Effect.map((result) => fillOutcome(result, kinds, site, values.until)),
        Effect.catch(({ message }) =>
          Effect.succeed(
            nothing(`${message} ${holdsUntil(values.until)}`, "The login couldn't be typed."),
          ),
        ),
      );
    });
  const held = yield* store.held.pipe(Effect.mapError(refused));
  for (const yes of held) {
    if (yes.thread !== threadId || yes.login !== login.id || yes.site !== site) continue;
    if (yes.tab !== undefined && yes.tab !== tab) continue;
    // The store may not have heard yet that the thread ended. One that can't be looked up is no Yes.
    if (yield* endedSince(yes).pipe(Effect.orElseSucceed(() => true))) continue;
    const outcome = yield* type(yes.run).pipe(
      Effect.asSome,
      Effect.catchTags({
        // It ended just now, or the login was changed: the owner is asked again.
        LoginUseRefused: () => Effect.succeed(Option.none<Outcome>()),
      }),
      Effect.uninterruptible,
    );
    if (Option.isSome(outcome)) return outcome.value;
  }
  return yield* askOwner(asker, { ...cardParts(login, site, reason, asker), target }, (run) =>
    type(run).pipe(Effect.catchTags({ LoginUseRefused: (error) => Effect.fail(refused(error)) })),
  );
});

/** Who asks and why, once both are known to fit the card. */
const readAsker = Effect.fn("logins.readAsker")(function* (why: string | undefined) {
  const scope = yield* McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "t3_logins")),
  );
  // Before anything else is looked up, so that no end during that goes unseen.
  const since = yield* (yield* EventSinkV2)
    .latestSequence({ threadId: scope.thread.threadId })
    .pipe(Effect.mapError(unavailable));
  const { caller } = yield* readCaller();
  if (caller === undefined) return yield* unavailable();
  if (threadEnded(caller)) return yield* ended();
  const reason = why?.trim() ?? "";
  if (!showsAsWritten(reason, REASON_LIMIT)) return yield* invalid(REASON_RULE);
  const { id: threadId, projectId } = caller;
  if (!showsAsWritten(threadId) || threadId.includes(" ")) {
    return yield* invalid(
      "This thread can't ask for a login itself. Have the thread that started it ask, for a tab of its own.",
    );
  }
  const project = yield* (yield* Project.ProjectService)
    .getById(projectId)
    .pipe(Effect.mapError(unavailable));
  const asker: Asker = {
    since,
    threadId,
    title: caller.title,
    projectId,
    project: Option.match(project, { onNone: () => "", onSome: ({ title }) => title }),
  };
  return { scope, asker, reason };
});

const useLogin = Effect.fn("logins.use")(function* (input: {
  readonly login: number;
  readonly reason?: string | undefined;
  readonly tabId?: string | undefined;
  readonly mcpServer?: McpServerName | undefined;
  readonly header?: string | undefined;
}) {
  const { scope, asker, reason } = yield* readAsker(input.reason);
  const { threadId } = asker;
  const { logins } = yield* (yield* LoginStore.LoginStore).list.pipe(Effect.mapError(refused));
  const login = logins.find(({ id }) => id === input.login);
  if (login === undefined) {
    return yield* invalid("There is no such login. A call without `login` lists them.");
  }
  const asked: Asked = { asker, login, reason };
  const { tabId, mcpServer } = input;
  if (tabId !== undefined && mcpServer === undefined) {
    return told(
      yield* signIn(asked, { threadId, tabId, agentSessionId: hostAssignmentKey(scope) }),
    );
  }
  if (mcpServer !== undefined && tabId === undefined)
    return told(yield* giveKey(asked, mcpServer, input.header));
  return yield* invalid("A use needs either `tabId` or `mcpServer`.");
});

/** Asks the owner to save a login, and goes on to the sign-in if they chose that in the same press. */
const askForLogin = Effect.fn("logins.askForLogin")(function* (input: {
  readonly save: SaveRequest;
  readonly reason?: string | undefined;
  readonly tabId?: string | undefined;
}) {
  const { scope, asker, reason } = yield* readAsker(input.reason);
  const { threadId } = asker;
  const { tabId } = input;
  const page =
    tabId === undefined
      ? undefined
      : yield* loginPage({ threadId, tabId, agentSessionId: hostAssignmentKey(scope) });
  const signIn =
    tabId === undefined || page === undefined ? undefined : { tab: tabId, site: page.site };
  const { text, saved } = yield* oneCard(threadId, saveLogin(scope, input.save, reason, signIn));
  if (saved === undefined) return { done: false, text };
  if (!saved.signIn) return { done: true, text };
  const used = yield* useLogin({ login: saved.login.id, reason, tabId }).pipe(
    Effect.catch(({ message }) => Effect.succeed({ text: message })),
  );
  return { done: true, text: `${text} ${used.text}` };
});

const list = Effect.gen(function* () {
  const { caller } = yield* readCaller();
  if (caller === undefined) return yield* unavailable();
  const { store, logins } = yield* (yield* LoginStore.LoginStore).list.pipe(
    Effect.mapError(refused),
  );
  const tabs = yield* (yield* ServerBrowser.ServerBrowser).threadTabs(caller.id);
  return {
    logins: logins.map(({ id, name, sites, userName, hasCode }) => ({
      login: id,
      name,
      sites,
      userName,
      hasCode,
    })),
    tabs,
    ...(store === "ready" ? {} : { text: "This server has no store of logins." }),
  };
});

export const layer = McpToolAccess.toLayer(LoginsToolkit, {
  t3_logins: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { save } = input;
      if (save !== undefined) {
        if (input.login !== undefined || input.mcpServer !== undefined) {
          return yield* invalid("`save` goes with `reason` and `tabId` only.");
        }
        return yield* askForLogin({ ...input, save });
      }
      if (input.login === undefined) return yield* list;
      return yield* useLogin({ ...input, login: input.login });
    }),
  ),
});
