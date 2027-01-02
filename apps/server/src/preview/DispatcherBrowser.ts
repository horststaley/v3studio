// Holds a project's dispatcher browser beneath the page. All traffic goes through a proxy that
// dials only public https hosts the owner hasn't refused. Each document (tab, frame, popup, redirect)
// must come from a site the owner opened. What a page loads besides may come from other public hosts,
// or few sites would work: so an open page can pass on what is typed into it.
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowDispatcherSites } from "@t3tools/contracts/workflow";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { isPrivateNetworkHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type { BrowserContext, CDPSession } from "playwright-core";

import { configuredHostedAppUrlConfig, NIGHTLY_HOSTED_APP_URL } from "../cloud/publicConfig.ts";
import { makePublicProxy } from "../htmlRender/publicProxy.ts";
import { workflowOriginOf } from "../mcp/workflowRoles.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import {
  DispatcherSites,
  isSiteName,
  refusalsReadable,
  standingOf,
} from "../workflows/dispatcherSites.ts";

/** How long a look at the owner's settings holds, as in the box's proxy. */
const SITES_HOLD_MS = 5_000;
const BLOCKED_LIMIT = 100;
/** Two looks in a row find it off, so settings that can't be read for a moment close no tab. */
const OFF_LOOK_INTERVAL = "30 seconds";

const isUnder = (host: string, site: string) => host === site || host.endsWith(`.${site}`);
const GITHUB = ["github.com", "githubcopilot.com"];
const isGitHub = (host: string) => GITHUB.some((site) => isUnder(host, site));

/** Where V3 Studio's own web app is served, besides this server. */
const studioHosts = Effect.gen(function* () {
  const configured = yield* configuredHostedAppUrlConfig.pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  return new Set(
    [DEFAULT_HOSTED_APP_URL, NIGHTLY_HOSTED_APP_URL, ...Option.toArray(configured)].map(
      (url) => new URL(url).hostname,
    ),
  );
});

/** Why no stored login of the owner's goes to `site` for a dispatcher; null when one may. */
export const neverSignsIn = Effect.fn("DispatcherBrowser.neverSignsIn")(function* (site: string) {
  // A name with a dot at its end leads to the same place.
  const host = (URL.parse(`https://${site}`)?.hostname ?? site).replace(/\.$/, "");
  if (isGitHub(host)) {
    return "A project's dispatcher is never signed in to GitHub, so the owner wasn't asked. Read GitHub signed out in the browser, and use `git` and `gh` in your box for the rest.";
  }
  if ((yield* studioHosts).has(host) || isTailnetHost(host)) {
    return "A project's dispatcher is never signed in to V3 Studio, or to anything in the tailnet, so the owner wasn't asked.";
  }
  return null;
});

/** Why a page doesn't open, in words for the owner too; `ask` is the agent's next step. */
export interface PageRefusal {
  readonly words: string;
  readonly ask?: string;
}

/** Why a document at `address` may not show in a dispatcher's tab; null when it may. */
export const pageRefusal = (
  sites: WorkflowDispatcherSites | null,
  studio: ReadonlySet<string>,
  address: string,
): PageRefusal | null => {
  const url = URL.parse(address);
  // A page the browser makes itself, or one written by the page that opened it.
  if (url && ["about:", "data:", "chrome-error:"].includes(url.protocol)) return null;
  if (url?.protocol === "blob:") return pageRefusal(sites, studio, url.pathname);
  if (sites === null) return { words: "This project's dispatcher is off, so its browser is too." };
  if (!refusalsReadable(sites)) {
    return {
      words:
        "The sites the owner refused this project's dispatcher have an entry that names no site, so no page opens until it is fixed in the project's workflow settings.",
    };
  }
  if (
    (url?.protocol !== "https:" && url?.protocol !== "http:") ||
    url.port !== "" ||
    !isSiteName(url.hostname) ||
    isPrivateNetworkHost(url.hostname)
  ) {
    return {
      words:
        "A dispatcher's browser opens only public sites, by their name and over https on the usual port: nothing on this server, in a private network or in the tailnet.",
    };
  }
  const site = url.hostname;
  if (studio.has(site)) return { words: "V3 Studio never opens in a dispatcher's browser." };
  switch (standingOf(sites, site)) {
    case "allowed":
      return null;
    case "refused":
      return { words: `The owner said no to ${site} for this project's dispatcher.` };
    case "unasked":
      return {
        words: `The owner hasn't opened ${site} to this project's dispatcher.`,
        ask: `Ask for it with \`t3_dispatch\`, action \`site\` and \`site\` ${site}.`,
      };
  }
};

/** Whether a page may load things from `host`: any public site the owner hasn't refused. */
export const mayLoadFrom = (
  sites: WorkflowDispatcherSites | null,
  studio: ReadonlySet<string>,
  host: string,
): boolean =>
  sites !== null &&
  refusalsReadable(sites) &&
  isSiteName(host) &&
  !isPrivateNetworkHost(host) &&
  !studio.has(host) &&
  standingOf(sites, host) !== "refused";

interface BlockedPage extends PageRefusal {
  readonly url: string;
}

/** What a held profile's browser runs behind, from before it starts until it is gone. */
export interface ContextGuard {
  readonly start: () => Promise<{
    readonly proxyPort: number;
    /** Holds the pages of `context`, which has opened none yet. */
    readonly attach: (context: BrowserContext) => Promise<void>;
    readonly release: () => Promise<void>;
  }>;
}

export interface DispatcherHold extends ContextGuard {
  /** No client can name it: a profile's id has no control characters. */
  readonly profileId: string;
  readonly refusalOf: (address: string) => Promise<PageRefusal | null>;
  /** Why the last document wanted at this address, or in this frame, was kept out. */
  readonly blocked: (at: {
    readonly url?: string;
    readonly frameId?: string;
  }) => BlockedPage | undefined;
}

/**
 * GitHub's cookies go before each request to it and with each answer, before the page has that: a
 * WebSocket isn't paused. So no sign-in there, by the owner's hand either, gets past its first step. A cookie set again as expired is removed;
 * Playwright's own removal would empty the whole profile for a moment.
 */
const forgetGitHub = async (cdp: CDPSession) => {
  const { cookies } = await cdp.send("Storage.getCookies");
  const held = cookies.filter(({ domain }) => isGitHub(domain.replace(/^\./, "")));
  if (held.length === 0) return;
  await cdp.send("Storage.setCookies", {
    cookies: held.map(({ size: _size, session: _session, ...cookie }) => ({
      ...cookie,
      expires: 1,
    })),
  });
};

const withoutFragment = (url: string) => url.split("#", 1)[0]!;

const makeHold = (options: {
  readonly projectId: ProjectId;
  readonly sites: () => Promise<WorkflowDispatcherSites | null>;
  readonly studio: ReadonlySet<string>;
  readonly startProxy: (allows: (host: string) => Promise<boolean>) => Promise<{
    readonly port: number;
    /** Runs `close` once the dispatcher has been turned off, unless released before. */
    readonly onceOff: (close: () => void) => void;
    readonly release: () => Promise<void>;
  }>;
}): DispatcherHold => {
  const blocked: Array<BlockedPage & { readonly frameId: string }> = [];
  const refusalOf = async (address: string) =>
    pageRefusal(await options.sites(), options.studio, address);

  const attach = async (context: BrowserContext, onceOff: (close: () => void) => void) => {
    const browser = context.browser();
    if (!browser) throw new Error("The dispatcher's browser can't be held to its sites.");
    // The whole browser's session: it also sees a popup's first request, and every frame's.
    const cdp = await browser.newBrowserCDPSession();
    const close = () => void context.close().catch(Function.constVoid);
    cdp.on("close", close);
    onceOff(close);
    cdp.on("Fetch.requestPaused", (paused) => {
      const { requestId, request, resourceType, frameId } = paused;
      const answer = async () => {
        if (paused.responseStatusCode !== undefined || paused.responseErrorReason !== undefined) {
          await forgetGitHub(cdp);
          return cdp.send("Fetch.continueResponse", { requestId });
        }
        const url = new URL(request.url);
        if (resourceType === "Document") {
          const refusal = await refusalOf(request.url);
          if (refusal !== null) {
            blocked.push({ ...refusal, url: withoutFragment(request.url), frameId });
            blocked.splice(0, blocked.length - BLOCKED_LIMIT);
            return cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
          }
          if (url.protocol === "http:") {
            url.protocol = "https:";
            return cdp.send("Fetch.fulfillRequest", {
              requestId,
              responseCode: 307,
              responseHeaders: [{ name: "Location", value: url.href }],
            });
          }
        }
        if (isGitHub(url.hostname)) await forgetGitHub(cdp);
        return cdp.send("Fetch.continueRequest", { requestId });
      };
      void answer()
        .catch(() => cdp.send("Fetch.failRequest", { requestId, errorReason: "Failed" }))
        .catch(Function.constVoid);
    });
    await cdp.send("Fetch.enable", {
      patterns: [
        { urlPattern: "*", resourceType: "Document" },
        ...GITHUB.flatMap((site) => [`*://${site}/*`, `*://*.${site}/*`]).flatMap((urlPattern) => [
          { urlPattern },
          { urlPattern, requestStage: "Response" as const },
        ]),
      ],
    });
  };

  return {
    profileId: `dispatcher\u0000${options.projectId}`,
    refusalOf,
    blocked: ({ url, frameId }) =>
      blocked.findLast(
        (one) => one.frameId === frameId || (url !== undefined && one.url === withoutFragment(url)),
      ),
    start: async () => {
      const proxy = await options.startProxy(async (host) =>
        mayLoadFrom(await options.sites(), options.studio, host),
      );
      return {
        proxyPort: proxy.port,
        attach: (context) => attach(context, proxy.onceOff),
        release: proxy.release,
      };
    },
  };
};

export class DispatcherThreadUnread extends Schema.TaggedError<DispatcherThreadUnread>()(
  "DispatcherThreadUnread",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "V3 Studio couldn't look up whose browser this thread has, so no tab opens. Try again.";
  }
}

export class DispatcherBrowser extends Context.Service<
  DispatcherBrowser,
  {
    /** What holds the tabs of `threadId`, when a project's dispatcher or its subagent runs there. */
    readonly holdOf: (
      threadId: ThreadId,
    ) => Effect.Effect<DispatcherHold | null, DispatcherThreadUnread>;
  }
>()("t3/preview/DispatcherBrowser") {}

/** @public */
export const make = Effect.gen(function* DispatcherBrowserMake() {
  const store = yield* ProjectionStoreV2;
  const dispatcherSites = yield* DispatcherSites;
  const services = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(services);
  const studio = yield* studioHosts;
  const holds = new Map<ProjectId, DispatcherHold>();

  const holdFor = (projectId: ProjectId) => {
    let looked: { readonly at: number; readonly sites: Promise<WorkflowDispatcherSites | null> };
    const look = Effect.fn("DispatcherBrowser.sites")(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (looked === undefined || now - looked.at >= SITES_HOLD_MS) {
        // Settings that can't be read open nothing, as for the box's proxy.
        const sites = runPromise(
          dispatcherSites.of(projectId).pipe(Effect.orElseSucceed(() => null)),
        ).catch(() => null);
        looked = { at: now, sites };
      }
      const { sites } = looked;
      return yield* Effect.promise(() => sites);
    });
    return makeHold({
      projectId,
      studio,
      sites: () => runPromise(look()),
      startProxy: async (allows) => {
        const scope = await runPromise(Scope.make());
        const release = () => runPromise(Scope.close(scope, Exit.void));
        try {
          const { port } = await runPromise(
            makePublicProxy({ allowRemote: true, allows }).pipe(Scope.provide(scope)),
          );
          const isOff = Effect.sleep(OFF_LOOK_INTERVAL).pipe(
            Effect.andThen(look()),
            Effect.map((sites) => sites === null),
          );
          const onceOff = (close: () => void) =>
            void runPromise(
              isOff.pipe(
                Effect.repeat({ until: Boolean }),
                Effect.andThen(isOff),
                // On at the second look: it starts over with the first.
                Effect.repeat({ until: Boolean }),
                Effect.andThen(Effect.sync(close)),
                Effect.forkIn(scope),
              ),
            );
          return { port, onceOff, release };
        } catch (cause) {
          await release();
          throw cause;
        }
      },
    });
  };

  return DispatcherBrowser.of({
    holdOf: Effect.fn("DispatcherBrowser.holdOf")(function* (threadId) {
      const unread = (cause: unknown) => new DispatcherThreadUnread({ cause });
      const thread = yield* store.findThread(threadId).pipe(Effect.mapError(unread));
      // A chat's browser can be open before its first message makes the thread.
      if (thread === null) return null;
      const origin = yield* workflowOriginOf(thread, store.findThread);
      if (Option.isNone(origin)) return yield* new DispatcherThreadUnread({});
      if (origin.value?.role !== "dispatcher") return null;
      const held = holds.get(thread.projectId) ?? holdFor(thread.projectId);
      holds.set(thread.projectId, held);
      return held;
    }),
  });
});

export const layer = Layer.effect(DispatcherBrowser, make);
