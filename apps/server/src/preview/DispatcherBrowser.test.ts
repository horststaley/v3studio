// oxlint-disable effecttsgo/node-builtin-import -- The test serves a made-up internet over TLS.
import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  WorkflowAgentRole,
} from "@t3tools/contracts/orchestrationV2";
import type { PreviewEvent, PreviewTabId } from "@t3tools/contracts/preview";
import type {
  PreviewAutomationOperation,
  PreviewAutomationSnapshot,
  PreviewAutomationStatus,
} from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { WorkflowDispatcherSites } from "@t3tools/contracts/workflow";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import { chromium, type LaunchOptions } from "playwright-core";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { PublicProxyNet } from "../htmlRender/publicProxy.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import * as DispatcherSites from "../workflows/dispatcherSites.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";
import * as DispatcherBrowser from "./DispatcherBrowser.ts";
import * as Manager from "./Manager.ts";
import * as PreviewAgentActivity from "./PreviewAgentActivity.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import { ServerBrowserContexts } from "./ServerBrowserContexts.ts";

const ENVIRONMENT = EnvironmentId.make("dispatcher-browser");
const GARDEN = ProjectId.make("garden");
const ORCHARD = ProjectId.make("orchard");
const PUBLIC = "93.184.215.14";

const thread = (id: string, projectId: ProjectId, role?: WorkflowAgentRole) =>
  ({
    id: ThreadId.make(id),
    projectId,
    createdBy: "user",
    lineage: { parentThreadId: null, relationshipToParent: null },
    ...(role === undefined ? {} : { workflowRun: { role } }),
  }) as unknown as OrchestrationV2AppThread;
const THREADS = [
  thread("garden-dispatcher", GARDEN, "dispatcher"),
  thread("orchard-dispatcher", ORCHARD, "dispatcher"),
  thread("garden-chat", GARDEN),
  {
    ...thread("garden-subagent", GARDEN),
    lineage: { parentThreadId: "garden-dispatcher", relationshipToParent: "subagent" },
  } as unknown as OrchestrationV2AppThread,
  {
    ...thread("garden-lost", GARDEN),
    lineage: { parentThreadId: "gone", relationshipToParent: "subagent" },
  } as unknown as OrchestrationV2AppThread,
];

const sites = (more: Partial<WorkflowDispatcherSites> = {}): WorkflowDispatcherSites => ({
  all: false,
  allowed: ["*.github.com", "shop.example.com", "docs.example.com", "inside.example.com"],
  refused: ["ads.example.com"],
  ...more,
});

const threadStore = Layer.succeed(ProjectionStoreV2, {
  findThread: (id: ThreadId) =>
    Effect.succeed(THREADS.find((candidate) => candidate.id === id) ?? null),
} as Partial<ProjectionStoreV2["Service"]> as never);

const scopeOf = (threadId: string, workflowRole?: WorkflowAgentRole) => ({
  environmentId: ENVIRONMENT,
  thread: {
    threadId: ThreadId.make(threadId),
    providerSessionId: `session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(workflowRole === undefined ? {} : { workflowRole }),
  },
  client: undefined,
  requestNamespace: "dispatcher-browser",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
});

const page = (title: string, body = "") =>
  `<!doctype html><title>${title}</title><h1>${title}</h1>${body}`;

interface Internet {
  /** Each request that reached a site: its host, path and cookies. */
  readonly seen: Array<{ readonly host: string; readonly path: string; readonly cookie: string }>;
  readonly dialled: Array<string>;
  readonly port: number;
}

const answer = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  const host = request.headers.host ?? "";
  const path = request.url ?? "/";
  const html = (body: string, headers: Record<string, string | Array<string>> = {}) =>
    response.writeHead(200, { "content-type": "text/html", ...headers }).end(body);
  const [address, port] = path.split("?");
  switch (`${host}${address}`) {
    case "shop.example.com/":
      return html(
        page(
          "Shop",
          `<script src="https://cdn.example.net/lib.js"></script>
           <script src="https://ads.example.com/ad.js"></script>
           <a href="https://closed.example.com/">leave</a>
           <button onclick="window.open('https://closed.example.com/popup')">closed popup</button>
           <button onclick="window.open('https://docs.example.com/')">open popup</button>
           <button onclick="window.open('').document.write('<p>written here</p>')">own popup</button>
           <button onclick="setTimeout(ask)">ask first</button>
           <a id="late" download="late.txt" href="data:text/plain,late"></a>
           <script>
             const ask = () => {
               confirm("Go on?");
               console.log("went on");
               new Image().src = "https://ads.example.com/late";
               document.getElementById("late").click();
             };
           </script>`,
        ),
        { "set-cookie": "basket=garden; Secure; Path=/; Max-Age=86400" },
      );
    case "shop.example.com/files":
      return html(
        page(
          "Files",
          `<a href="https://cdn.example.net/file" download>elsewhere</a>
           <a href="/file" download>ours</a>`,
        ),
      );
    case "shop.example.com/file":
    case "cdn.example.net/file":
      return response
        .writeHead(200, { "content-disposition": `attachment; filename="${host}.txt"` })
        .end("seeds");
    case "shop.example.com/redirect":
      return response.writeHead(302, { location: "https://closed.example.com/after" }).end();
    case "shop.example.com/frame":
      return html(page("Framed", `<iframe src="https://closed.example.com/framed"></iframe>`));
    case "shop.example.com/sign-in":
      return html(
        page(
          "Sign in",
          `<form><input autocomplete="username"><input type="password" name="word"><button>Go</button></form>`,
        ),
      );
    case "shop.example.com/reach":
      return html(
        page(
          "Reach",
          `<p>trying</p><script>
            const tries = [
              fetch("https://ads.example.com/"),
              fetch("https://inside.example.com/"),
              fetch("https://192.168.1.1/"),
              // The made-up internet itself, as a page would find this server.
              fetch("https://127.0.0.1:${port}/"),
              fetch("https://localhost:${port}/"),
              ...["wss://ads.example.com/", "wss://inside.example.com/", "ws://127.0.0.1/"].map(
                (url) =>
                  new Promise((resolve, reject) => {
                    const socket = new WebSocket(url);
                    socket.onopen = resolve;
                    socket.onerror = reject;
                  }),
              ),
              new Promise((resolve, reject) => {
                const worker = new Worker(
                  URL.createObjectURL(
                    new Blob(['fetch("https://ads.example.com/").then(() => postMessage(1), () => postMessage(0))']),
                  ),
                );
                worker.onmessage = ({ data }) => (data ? resolve() : reject());
              }),
            ];
            Promise.allSettled(tries).then((ended) => {
              const open = ended.filter(({ status }) => status === "fulfilled").length;
              document.querySelector("p").textContent = open + " open, all tried";
            });
          </script>`,
        ),
      );
    case "cdn.example.net/lib.js":
    case "ads.example.com/ad.js":
      return response
        .writeHead(200, { "content-type": "text/javascript" })
        .end(`document.title += " + ${host}";`);
    case "shop.example.com/loads-github":
      return html(
        page(
          "Loads",
          `<script type="module">
            let asked = 0;
            for (const host of ["api.github.com", "api.githubcopilot.com"])
              for (const _ of [1, 2]) {
                await fetch("https://" + host + "/pixel", { mode: "no-cors", credentials: "include" });
                asked++;
              }
            for (const host of ["api.github.com", "api.githubcopilot.com"])
              await new Promise((done) => (new WebSocket("wss://" + host + "/live").onclose = done));
            document.body.append("asked " + asked + " times");
          </script>`,
        ),
      );
    case "api.github.com/pixel":
    case "api.githubcopilot.com/pixel":
      return html("", { "set-cookie": ["sess=half; Secure; SameSite=None; Path=/"] });
    case "github.com/login":
      return html(page("GitHub"), {
        "set-cookie": ["_gh_sess=half; Secure; Path=/", "theme=dark; Secure; Path=/; Max-Age=999"],
      });
    default:
      return html(page(host));
  }
};

const madeUpInternet = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "dispatcher-internet-" });
  const [key, cert] = [path.join(folder, "key.pem"), path.join(folder, "cert.pem")];
  const made = yield* Effect.scoped(
    Effect.flatMap(
      ChildProcess.make("openssl", [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "2",
        "-subj",
        "/CN=example.com",
        "-keyout",
        key,
        "-out",
        cert,
      ]),
      (handle) => handle.exitCode,
    ),
  );
  expect(made).toBe(0);
  const seen: Internet["seen"] = [];
  const [keyText, certText] = yield* Effect.all([fs.readFileString(key), fs.readFileString(cert)]);
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttps.Server>((resume) => {
      const server = NodeHttps.createServer(
        { key: keyText, cert: certText },
        (request, response) => {
          seen.push({
            host: request.headers.host ?? "",
            path: request.url ?? "",
            cookie: request.headers.cookie ?? "",
          });
          answer(request, response);
        },
      );
      server.on("upgrade", ({ url, headers }, socket) => {
        seen.push({ host: headers.host ?? "", path: url ?? "", cookie: headers.cookie ?? "" });
        socket.destroy();
      });
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );
  return { seen, dialled: [], port: (server.address() as NodeNet.AddressInfo).port } as Internet;
});

/** The names that lead to private addresses; every other is the made-up internet's. */
const PRIVATE: Record<string, string> = { "inside.example.com": "10.1.2.3" };

/** Without a path Playwright takes the headless shell it installed. */
const shell = ({ executablePath: _path, ...launch }: LaunchOptions = {}) => ({
  ...launch,
  chromiumSandbox: false,
});

const bench = Effect.fnUntraced(function* (
  executable: PreviewBrowser.PreviewBrowser["Service"]["executable"] = Effect.succeed("installed"),
) {
  const internet = yield* madeUpInternet;
  const allowed = new Map<string, WorkflowDispatcherSites | null>([
    [GARDEN, sites()],
    [ORCHARD, sites()],
  ]);
  /** How far the clock of the sites' five seconds is ahead. */
  const later = { ms: 0 };
  /** Lets one look pass at whether the dispatcher is still on. */
  const looks = yield* Queue.unbounded<void>();
  /** Gets one each time such a look is waited for. */
  const waits = yield* Queue.unbounded<void>();
  const clock = yield* Clock.Clock;
  const now = () => clock.currentTimeMillisUnsafe() + later.ms;
  const layer = ServerBrowser.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Broker.layer,
        Manager.layer,
        DesktopBrowserChannel.layer,
        PreviewAgentActivity.layer,
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(ENVIRONMENT),
          getDescriptor: Effect.die("unused descriptor"),
        }),
        Layer.succeed(PreviewBrowser.PreviewBrowser, {
          executable,
          install: Effect.succeed({ installed: true, downloadedBytes: 0, totalBytes: 0 }),
          installed: Effect.option(executable),
        }),
        DispatcherBrowser.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              threadStore,
              Layer.succeed(Clock.Clock, {
                currentTimeMillisUnsafe: now,
                currentTimeMillis: Effect.sync(now),
                currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
                currentTimeNanos: clock.currentTimeNanos,
                monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
                monotonicTimeNanos: clock.monotonicTimeNanos,
                sleep: (duration) =>
                  Duration.toSeconds(duration) === 30
                    ? Effect.andThen(Queue.offer(waits, undefined), Queue.take(looks))
                    : clock.sleep(duration),
              }),
              Layer.succeed(DispatcherSites.DispatcherSites, {
                of: (projectId) => Effect.sync(() => allowed.get(projectId) ?? null),
              }),
              Layer.succeed(PublicProxyNet, {
                lookup: async (host) => [{ address: PRIVATE[host] ?? PUBLIC, family: 4 }],
                connect: (options) => {
                  internet.dialled.push(options.host ?? "");
                  return NodeNet.connect(internet.port, "127.0.0.1");
                },
              }),
            ),
          ),
        ),
        Layer.succeed(ServerBrowser.ServerBrowserContextsProvider, {
          create: (options) =>
            new ServerBrowserContexts({
              ...options,
              browserType: {
                launch: (launch) => chromium.launch(shell(launch)),
                launchPersistentContext: (folder, launch) =>
                  chromium.launchPersistentContext(folder, {
                    ...shell(launch),
                    ignoreHTTPSErrors: true,
                  }),
              },
            }),
          grantPreviewPermissions: async () => {},
          presentAsChrome: async () => {},
        }),
      ),
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-dispatcher-browser-" })),
  );
  const services = yield* Layer.build(layer);
  const broker = Context.get(services, Broker.PreviewAutomationBroker);
  // The browser joins the broker in a fiber of its own.
  yield* Effect.yieldNow;
  const act =
    (scope: ReturnType<typeof scopeOf>) =>
    <A = PreviewAutomationStatus>(
      operation: PreviewAutomationOperation,
      input: object = {},
      tabId?: PreviewTabId | null,
    ) =>
      broker.invoke<A>({
        scope,
        operation,
        input,
        timeoutMs: 10_000,
        ...(tabId ? { tabId } : {}),
      });
  return {
    internet,
    allowed,
    later,
    looks,
    waits,
    act,
    browser: Context.get(services, ServerBrowser.ServerBrowser),
    manager: Context.get(services, Manager.PreviewManager),
    garden: act(scopeOf("garden-dispatcher", "dispatcher")),
    orchard: act(scopeOf("orchard-dispatcher", "dispatcher")),
  };
});

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** The tab that opens after the events began to be listened to. */
const popupOf = (events: PubSub.Subscription<PreviewEvent>) =>
  Stream.fromSubscription(events).pipe(
    Stream.filter((event) => event.type === "opened"),
    Stream.runHead,
    Effect.map((event) => Option.getOrThrow(event).tabId as PreviewTabId),
  );

const live = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof platform>>) =>
  Effect.scoped(effect).pipe(Effect.provide(platform));

it.live("opens only the sites the owner opened, by address, redirect, frame and popup", () =>
  live(
    Effect.gen(function* () {
      const { garden, internet } = yield* bench();

      const shop = yield* garden("open", { url: "https://shop.example.com/" });
      // What the page loads from another public site works; what the owner refused never leaves.
      expect(shop).toMatchObject({
        url: "https://shop.example.com/",
        title: "Shop + cdn.example.net",
      });
      expect(shop).not.toHaveProperty("profiles");
      expect(internet.dialled).not.toContain("ads.example.com");

      const failed = (url: string) =>
        garden("navigate", { url }, shop.tabId).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );
      expect(yield* failed("https://closed.example.com/")).toContain(
        "The owner hasn't opened closed.example.com to this project's dispatcher. Ask for it with `t3_dispatch`",
      );
      expect(yield* failed("https://shop.example.com/redirect")).toContain(
        "The owner hasn't opened closed.example.com",
      );
      expect(yield* failed("https://ads.example.com/")).toContain(
        "The owner said no to ads.example.com",
      );
      for (const url of [
        "http://localhost:3773/",
        "https://127.0.0.1/",
        "https://[::1]/",
        "https://192.168.1.1/",
        "https://box.tail1234.ts.net/",
        "https://shop.example.com:8443/",
      ]) {
        expect(yield* failed(url), url).toContain("opens only public sites");
      }
      // Its name is allowed, but it leads into a private network.
      expect(yield* failed("https://inside.example.com/")).toContain("or a private network");
      expect(internet.dialled).not.toContain("inside.example.com");

      yield* garden("navigate", { url: "https://shop.example.com/frame" }, shop.tabId);
      const framed = yield* garden<PreviewAutomationSnapshot>("snapshot", {}, shop.tabId);
      expect(JSON.stringify(framed)).toContain("The owner hasn't opened closed.example.com");
    }),
  ),
);

it.live("holds what an open page does: its popups, files and requests", () =>
  live(
    Effect.gen(function* () {
      const { garden, internet, manager } = yield* bench();
      const reached = () => internet.seen.map(({ host, path }) => `${host}${path}`);
      const shop = yield* garden("open");
      // http becomes https before anything is sent.
      expect(
        yield* garden("navigate", { url: "http://shop.example.com/" }, shop.tabId),
      ).toMatchObject({ url: "https://shop.example.com/" });
      const events = yield* manager.subscribeEvents;
      yield* garden("click", { locator: "text=closed popup" }, shop.tabId);
      const closed = yield* popupOf(events);
      expect(yield* garden<PreviewAutomationSnapshot>("snapshot", {}, closed)).toMatchObject({
        url: "https://closed.example.com/popup",
        loadError: { description: expect.stringContaining("hasn't opened closed.example.com") },
      });
      yield* garden("click", { locator: "text=open popup" }, shop.tabId);
      const docs = yield* popupOf(events);
      yield* garden("waitFor", { text: "docs.example.com" }, docs);
      yield* garden("click", { locator: "text=leave" }, shop.tabId);
      expect(yield* garden<PreviewAutomationSnapshot>("snapshot", {}, shop.tabId)).toMatchObject({
        loadError: { description: expect.stringContaining("hasn't opened closed.example.com") },
      });
      // The page's own requests don't get past the proxy either, whatever they are.
      yield* garden(
        "navigate",
        { url: `https://shop.example.com/reach?${internet.port}` },
        shop.tabId,
      );
      yield* garden("waitFor", { text: "0 open, all tried" }, shop.tabId);
      expect(internet.dialled.filter((host) => host !== "cdn.example.net")).toEqual(
        internet.dialled.filter((host) => ["shop.example.com", "docs.example.com"].includes(host)),
      );
      expect(reached().filter((at) => at.startsWith("closed."))).toEqual([]);
      expect(internet.dialled).not.toContain("closed.example.com");

      // A file comes only from an open site too.
      yield* garden("navigate", { url: "https://shop.example.com/files" }, shop.tabId);
      yield* garden("click", { locator: "text=ours" }, shop.tabId);
      const downloads = yield* garden("status", {}, shop.tabId).pipe(
        Effect.map((status) => status.downloads ?? []),
        Effect.repeat({
          until: (files) => files.length > 0,
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- another process, Chromium, tells this by the tab's status alone
          schedule: Schedule.spaced("50 millis"),
        }),
      );
      expect(downloads.map(({ fileName }) => fileName)).toEqual(["shop.example.com.txt"]);
      yield* garden("click", { locator: "text=elsewhere" }, shop.tabId);
      const left = yield* garden("status", {}, shop.tabId).pipe(
        Effect.repeat({
          until: (status) => status.loadError !== undefined,
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- another process, Chromium, tells this by the tab's status alone
          schedule: Schedule.spaced("50 millis"),
        }),
      );
      expect(left.loadError?.description).toContain("hasn't opened cdn.example.net");
      expect(reached()).not.toContain("cdn.example.net/file");
    }),
  ),
);

it.live(
  "gives each project a profile of its own, and takes a tab back when the owner closes its site",
  () =>
    live(
      Effect.gen(function* () {
        const { allowed, browser, garden, orchard, internet, later, manager } = yield* bench();
        const shop = { url: "https://shop.example.com/" };
        const visits = () =>
          internet.seen.flatMap(({ host, path, cookie }) =>
            host === "shop.example.com" && path === "/" ? [cookie] : [],
          );
        const opened = yield* garden("open", shop);
        yield* garden("navigate", shop, opened.tabId);
        yield* orchard("open", shop);
        expect(visits()).toEqual(["", "basket=garden", ""]);

        // No desktop app with the owner's profile ever loads the tab.
        const { sessions } = yield* manager.list({ threadId: ThreadId.make("garden-dispatcher") });
        expect(sessions).toMatchObject([{ headless: true }]);
        expect(
          yield* garden("open", { ...shop, profileId: "default" }).pipe(Effect.flip),
        ).toMatchObject({ message: expect.stringContaining("its project's own browser profile") });
        expect(
          yield* garden("upload", { paths: ["/etc/hostname"] }, opened.tabId).pipe(Effect.flip),
        ).toMatchObject({ message: expect.stringContaining("can't send files of this server") });

        // The owner can take the tab over on a phone or the web.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const viewer = yield* browser.attachViewer({
              threadId: "garden-dispatcher",
              tabId: opened.tabId!,
              canOperate: true,
              maxWidth: 800,
              maxHeight: 600,
              quality: 50,
            });
            yield* viewer.input({ type: "takeControl" } as never);
            yield* Stream.fromQueue(viewer.output).pipe(
              Stream.filter((item) => item._tag === "control" && item.controller === "you"),
              Stream.take(1),
              Stream.runDrain,
            );
          }),
        );

        const events = yield* manager.subscribeEvents;
        yield* garden("click", { locator: "text=own popup" }, opened.tabId);
        const written = yield* popupOf(events);
        yield* garden("waitFor", { text: "written here" }, written);

        yield* garden("click", { locator: "text=ask first" }, opened.tabId);
        yield* garden("status", {}, opened.tabId).pipe(
          Effect.repeat({
            until: ({ dialog }) => dialog != null,
            // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- another process, Chromium, tells this by the tab's status alone
            schedule: Schedule.spaced("50 millis"),
          }),
        );
        allowed.set(GARDEN, sites({ refused: ["shop.example.com"] }));
        later.ms += 5_000;
        expect(yield* garden("status", {}, opened.tabId)).toMatchObject({
          url: "https://shop.example.com/",
          title: null,
          dialog: { type: "confirm", message: "" },
        });
        // The closed page gets no yes, but its dialog would block leaving it.
        expect(
          yield* garden("dialog", { accept: true }, opened.tabId).pipe(Effect.flip),
        ).toMatchObject({
          message: expect.stringMatching(/said no to shop\.example\.com.* Dismiss the dialog/),
        });
        expect(yield* garden("dialog", { accept: false }, opened.tabId)).toMatchObject({
          title: null,
        });
        expect(yield* garden("snapshot", {}, opened.tabId).pipe(Effect.flip)).toMatchObject({
          message: expect.stringContaining("The owner said no to shop.example.com"),
        });
        // Nor what the page wrote, or still writes, into a popup without an address.
        expect(yield* garden("snapshot", {}, written).pipe(Effect.flip)).toMatchObject({
          message: expect.stringContaining("The owner said no to shop.example.com"),
        });
        // Nor does it hear, once it has left, what the page did after that.
        yield* garden("navigate", { url: "https://docs.example.com/" }, opened.tabId);
        const after = yield* garden<PreviewAutomationSnapshot>("snapshot", {}, opened.tabId);
        expect(after).toMatchObject({ url: "https://docs.example.com/" });
        expect(after.consoleEntries.map(({ text }) => text)).not.toContain("went on");
        // Nor of what that page asked for, but of the new page's own request.
        const requests = after.networkEntries.map(({ url }) => url);
        expect(requests).not.toContain("https://ads.example.com/late");
        expect(requests).toContain("https://docs.example.com/");
        expect(after.networkEntries).toContainEqual(
          expect.objectContaining({
            url: "https://ads.example.com/ad.js",
            errorText: expect.stringContaining("a site the owner refused"),
          }),
        );
        expect(yield* garden("status", {}, opened.tabId)).toMatchObject({ downloads: [] });
        // Its dispatcher is off: nothing opens at all.
        allowed.delete(ORCHARD);
        for (const [operation, input] of [
          ["navigate", shop],
          ["open", { reuseExistingTab: false }],
        ] as const) {
          expect(yield* orchard(operation, input).pipe(Effect.flip), operation).toMatchObject({
            message: expect.stringContaining("This project's dispatcher is off"),
          });
        }
      }),
    ),
);

it.live("types a stored login into a held tab, and never into one the owner opened before", () =>
  live(
    Effect.gen(function* () {
      const { act, allowed, browser, garden, later, manager } = yield* bench();
      const opened = yield* garden("open", { url: "https://shop.example.com/sign-in" });
      const at = {
        threadId: "garden-dispatcher",
        tabId: opened.tabId!,
        agentSessionId: Broker.hostAssignmentKey(scopeOf("garden-dispatcher", "dispatcher")),
        dispatcher: true,
      };
      expect(yield* browser.loginPage(at)).toBe("https://shop.example.com");
      expect(
        yield* browser.fillStoredLogin(at, "https://shop.example.com", {
          username: "gardener",
          password: "Winter-Kettle",
        }),
      ).toMatchObject({ outcome: "filled", filled: ["username", "password"] });
      const shown = yield* garden<PreviewAutomationSnapshot>("snapshot", {}, opened.tabId);
      expect(JSON.stringify(shown)).not.toContain("Winter-Kettle");

      // The form is sent by its address, which every answer with an address hides it in.
      yield* garden("press", { key: "Enter" }, opened.tabId);
      yield* garden("waitFor", { urlIncludes: "word=" }, opened.tabId);
      for (const [operation, input] of [
        ["status", {}],
        ["status", { urlOnly: true }],
        ["snapshot", {}],
        ["open", {}],
      ] as const) {
        const answer = JSON.stringify(yield* garden(operation, input, opened.tabId));
        expect(answer, operation).toContain("/sign-in?word=");
        expect(answer, operation).not.toContain("Winter-Kettle");
      }
      const { sessions } = yield* manager.list({ threadId: ThreadId.make("garden-dispatcher") });
      expect(JSON.stringify(sessions)).not.toContain("Winter-Kettle");

      // A Yes from before the owner closed the site types nothing there any more.
      const was = allowed.get(GARDEN)!;
      allowed.set(GARDEN, sites({ refused: ["shop.example.com"] }));
      later.ms += 5_000;
      const refused = { message: expect.stringContaining("said no to shop.example.com") };
      expect(yield* browser.loginPage(at).pipe(Effect.flip)).toMatchObject(refused);
      expect(
        yield* browser
          .fillStoredLogin(at, "https://shop.example.com", { username: "gardener", password: "x" })
          .pipe(Effect.flip),
      ).toMatchObject(refused);
      allowed.set(GARDEN, was);
      later.ms += 5_000;

      // A tab without the hold is the owner's: the dispatcher neither uses it nor signs in there.
      const chat = act(scopeOf("garden-chat", "dispatcher"));
      const { tabId } = yield* manager.open({
        threadId: ThreadId.make("garden-chat"),
        runtime: "server",
      });
      for (const [operation, input] of [
        ["open", { url: "https://shop.example.com/" }],
        ["snapshot", {}],
        ["status", {}],
      ] as const) {
        expect(
          yield* chat(operation, input, tabId as PreviewTabId).pipe(Effect.flip),
        ).toMatchObject({
          message: expect.stringContaining("before the thread was a dispatcher's"),
        });
      }
      expect(yield* chat("open", { reuseExistingTab: false }).pipe(Effect.flip)).toMatchObject({
        message: expect.stringContaining("before the thread was a dispatcher's"),
      });
      expect(
        yield* browser.loginPage({ ...at, threadId: "garden-chat", tabId }).pipe(Effect.flip),
      ).toMatchObject({ message: expect.stringContaining("before the thread was") });
      expect(yield* browser.threadTabs("garden-chat", true)).toEqual([]);
      expect(yield* browser.threadTabs("garden-chat", false)).toMatchObject([{ tabId }]);
    }),
  ),
);

it.live("closes a dispatcher's tabs once it has been off for two looks in a row", () =>
  live(
    Effect.gen(function* () {
      const { garden, allowed, later, looks, waits, manager } = yield* bench();
      const events = yield* manager.subscribeEvents;
      const { tabId } = yield* garden("open", { url: "https://shop.example.com/" });
      const look = Effect.gen(function* () {
        yield* Queue.take(waits);
        later.ms += 30_000;
        yield* Queue.offer(looks, undefined);
      });
      /** The look is over once the next one is waited for. */
      const looked = Effect.andThen(Queue.take(waits), Queue.offer(waits, undefined));
      const was = allowed.get(GARDEN)!;
      // Off at one look and on at the next, as when the settings couldn't be read once.
      allowed.delete(GARDEN);
      yield* look;
      yield* looked;
      allowed.set(GARDEN, was);
      yield* look;
      yield* looked;
      expect(yield* garden("status", {}, tabId)).toMatchObject({ tabId });
      allowed.delete(GARDEN);
      // Off twice by now, but not in a row.
      yield* look;
      yield* looked;
      expect(yield* garden("status", {}, tabId)).toMatchObject({ tabId });
      yield* look;
      const closed = yield* Stream.fromSubscription(events).pipe(
        Stream.filter((event) => event.type === "closed"),
        Stream.runHead,
      );
      expect(Option.getOrThrow(closed)).toMatchObject({ tabId });
    }),
  ),
);

it.live("says what is missing, and the owner's one line, when the server has no browser", () =>
  live(
    Effect.gen(function* () {
      const { garden } = yield* bench(
        Effect.fail(new PreviewBrowser.PreviewBrowserDownloadRequiredError({ totalBytes: 1 })),
      );
      const { message } = yield* garden("open", { url: "https://shop.example.com/" }).pipe(
        Effect.flip,
      );
      expect(message).toContain("This server has no browser yet");
      expect(message).toContain("Settings → Browser");
      expect(message).toContain("Then go on with other work.");
    }),
  ),
);

it.effect("holds a dispatcher's thread and its subagents', and no other", () =>
  Effect.gen(function* () {
    const { holdOf } = yield* DispatcherBrowser.DispatcherBrowser;
    const profile = (id: string) =>
      Effect.map(holdOf(ThreadId.make(id)), (hold) => hold?.profileId ?? null);
    const garden = yield* profile("garden-dispatcher");
    expect(garden).toContain(GARDEN);
    expect(yield* profile("garden-subagent")).toBe(garden);
    expect(yield* profile("orchard-dispatcher")).not.toBe(garden);
    expect(yield* profile("garden-chat")).toBeNull();
    expect(yield* profile("not-sent-yet")).toBeNull();
    // Whose it is can't be told, so it gets no tab at all.
    expect(yield* profile("garden-lost").pipe(Effect.flip)).toBeInstanceOf(
      DispatcherBrowser.DispatcherThreadUnread,
    );
  }).pipe(
    Effect.provide(
      DispatcherBrowser.layer.pipe(
        Layer.provide(
          Layer.merge(
            threadStore,
            Layer.succeed(DispatcherSites.DispatcherSites, { of: () => Effect.succeed(sites()) }),
          ),
        ),
      ),
    ),
  ),
);

it.effect("names the sites no stored login of the owner's goes to for a dispatcher", () =>
  Effect.gen(function* () {
    for (const site of ["github.com", "gist.github.com", "api.githubcopilot.com", "github.com."]) {
      expect(yield* DispatcherBrowser.neverSignsIn(site), site).toContain("signed in to GitHub");
    }
    for (const site of [
      "app.t3.codes",
      "nightly.app.t3.codes",
      "app.t3.codes.",
      "box.tail1234.ts.net:8443",
    ]) {
      expect(yield* DispatcherBrowser.neverSignsIn(site), site).toContain("V3 Studio");
    }
    for (const site of ["shop.example.com", "notgithub.com", "github.com.example.com"]) {
      expect(yield* DispatcherBrowser.neverSignsIn(site), site).toBeNull();
    }
  }),
);

it("opens nothing while an entry among the refused sites can't be read", () => {
  const unreadable = sites({ all: true, refused: ["https://bad.example.com/path"] });
  const studio = new Set(["app.t3.codes"]);
  const refusal = (address: string, given = sites({ all: true })) =>
    DispatcherBrowser.pageRefusal(given, studio, address)?.words ?? null;
  expect(refusal("https://shop.example.com/", unreadable)).toContain("names no site");
  expect(refusal("about:blank", unreadable)).toContain("names no site");
  expect(DispatcherBrowser.mayLoadFrom(unreadable, studio, "cdn.example.net")).toBe(false);
  expect(refusal("https://anything.example.org/")).toBeNull();
  expect(refusal("https://app.t3.codes/")).toContain("V3 Studio never opens");
  expect(DispatcherBrowser.mayLoadFrom(sites(), studio, "app.t3.codes")).toBe(false);
  // A page's own blob is its site's; a file of this server is no site's.
  expect(refusal("blob:https://ads.example.com/1")).toContain("said no to ads.example.com");
  expect(refusal("blob:https://shop.example.com/1")).toBeNull();
  for (const address of ["file:///etc/hostname", "chrome://settings", "view-source:https://a.b"]) {
    expect(refusal(address), address).toContain("opens only public sites");
  }
  expect(refusal("about:blank")).toBeNull();
});

it.live("sends no GitHub request with a cookie, so no sign-in there holds", () =>
  live(
    Effect.gen(function* () {
      const { garden, internet } = yield* bench();
      const opened = yield* garden("open", { url: "https://github.com/login" });
      yield* garden("navigate", { url: "https://github.com/login" }, opened.tabId);
      yield* garden("navigate", { url: "https://gist.github.com/" }, opened.tabId);
      const github = internet.seen.filter(({ host }) => host.endsWith("github.com"));
      expect(github.length).toBeGreaterThanOrEqual(3);
      expect(github.every(({ cookie }) => cookie === "")).toBe(true);

      // Nor does what another page loads from GitHub, twice each.
      yield* garden("navigate", { url: "https://shop.example.com/loads-github" }, opened.tabId);
      yield* garden("waitFor", { text: "asked 4 times" }, opened.tabId);
      const loaded = internet.seen.filter(({ path }) => path === "/pixel");
      expect(loaded.map(({ host }) => host).toSorted()).toEqual([
        "api.github.com",
        "api.github.com",
        "api.githubcopilot.com",
        "api.githubcopilot.com",
      ]);
      expect(loaded.every(({ cookie }) => cookie === "")).toBe(true);
      const live = internet.seen.filter(({ path }) => path === "/live");
      expect(live.map(({ cookie }) => cookie)).toEqual(["", ""]);
    }),
  ),
);
