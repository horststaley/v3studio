// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers, effecttsgo/global-date -- A one-shot CI check on raw sockets, /proc and sudo, as the desktop launch check is.
// Runs the built server with the built web client, and the built desktop app, as a new user would
// (fresh home, no sign-ins, no forge credentials), under strace, with every DNS lookup on the machine
// sent through a recorder here that names the process behind each. Fails on a host the app's
// processes looked up or connected to that docs/privacy/outbound-hosts.json doesn't list as
// contacted. Fork CI runs it on a GitHub-hosted Linux runner: it repoints /etc/resolv.conf with sudo
// while it runs, so don't run it on your own machine.
import * as NodeChildProcess from "node:child_process";
import * as NodeDgram from "node:dgram";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { chromium, type Browser, type Page } from "playwright-core";

import { INVENTORY_PATH, type Inventory } from "./lib/privacy-check.ts";
import {
  compareWithInventory,
  dnsErrorResponse,
  keepTraceLine,
  namesByAddress,
  parseDnsMessage,
  parseTraceLog,
  type Connection,
  type DnsMessage,
  type Lookup,
  type Observed,
  type TraceLog,
} from "./lib/runtime-connections.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const FIXTURE_DB = NodePath.join(import.meta.dirname, "fixtures/desktop-launch/statev2.sqlite");
const THREAD_TITLE = "Release launch check";
const THREAD_MESSAGE = "The release opens and shows this thread.";
const SCREENS = [
  "/new",
  "/settings/general",
  "/settings/providers",
  "/settings/source-control",
  "/settings/integrations",
  "/settings/connections",
  "/settings/about",
  "/pull-requests",
  "/issues",
  "/usage",
];
const CANARY = "connection-check.invalid";
const RESOLV_CONF = "/etc/resolv.conf";
// The recorder's resolv.conf, and a plain-file resolv.conf while it's moved aside; fork-ci.yml's
// restore step uses both names.
const RESOLV_OURS = "/etc/resolv.connection-check.conf";
const RESOLV_SAVED = "/etc/resolv.connection-check.saved";
// systemd-resolved's upstream servers. Forwarding to its stub instead would loop: it takes a
// resolv.conf it doesn't manage as its own upstream, which while the check runs is the recorder.
const RESOLVED_UPSTREAMS = "/run/systemd/resolve/resolv.conf";
const NSSWITCH_CONF = "/etc/nsswitch.conf";
const STEP_TIMEOUT_MS = 60_000;
const STRACE_ARGS = [
  "-f",
  "--seccomp-bpf",
  "-qq",
  "-ttt",
  "-yy",
  "-s",
  "256",
  "-e",
  "trace=execve,connect,sendto,sendmsg,sendmmsg,clone,clone3,fork,vfork",
  "-e",
  "signal=none",
];

interface Options {
  /** chrome-headless-shell, as Playwright installs it; the web client runs in it. */
  readonly browser: string;
  /** A plain Electron executable and the unpackaged app directory, as Fork CI's Build job runs it. */
  readonly electron: string | undefined;
  readonly app: string | undefined;
  readonly idleMs: number;
  readonly artifactsDir: string;
  readonly resolver: string;
  /** This run's own folder, for homes and the resolver files. */
  readonly work: string;
}

function parseOptions(): Options {
  const { values } = NodeUtil.parseArgs({
    options: {
      browser: { type: "string" },
      electron: { type: "string" },
      app: { type: "string" },
      "idle-seconds": { type: "string", default: "330" },
      "artifacts-dir": { type: "string", default: "connection-check" },
      resolver: { type: "string", default: "127.0.0.153" },
    },
  });
  if (!values.browser || Boolean(values.electron) !== Boolean(values.app))
    throw new Error(
      "Usage: runtime-connection-check.ts --browser <chrome-headless-shell> [--electron <electron> --app <dir>]\n" +
        "  [--idle-seconds <n>] [--artifacts-dir <dir>] [--resolver <127.x.y.z>]",
    );
  const artifactsDir = NodePath.resolve(values["artifacts-dir"]);
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  return {
    browser: values.browser,
    electron: values.electron,
    app: values.app,
    idleMs: Number(values["idle-seconds"]) * 1000,
    artifactsDir,
    resolver: values.resolver,
    work: NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "connection-check-")),
  };
}

// Set by main, before anything else runs.
let options: Options;

const log = (message: string) => console.log(`[${new Date().toISOString()}] ${message}`);
const sudo = (...args: Array<string>) =>
  NodeChildProcess.execFileSync("sudo", ["-n", ...args], {
    stdio: ["ignore", "inherit", "inherit"],
  });

// The DNS recorder: forwards each lookup to the runner's resolver, and records the asking port and
// the processes holding a socket on it, found through /proc while the asker waits. The app runs as
// this user, so another user's socket is the runner's; one of ours nobody holds was let go of too
// soon, and fails. A lookup the app's trace shows it sending from that port is the app's anyway.

interface LookupRecord {
  readonly time: number;
  /** The asking port, and its transport. */
  readonly port: number;
  readonly transport: "udp" | "tcp";
  /** Every process holding a socket on the asking port (two families can share one). */
  readonly holders: ReadonlyArray<number>;
  /** Whether a socket of this user's on that port had no holder. */
  readonly unheld: boolean;
  readonly query: DnsMessage;
  response?: DnsMessage;
}
const records: Array<LookupRecord> = [];

/** The sockets bound to a local port, with the uid that owns each, from /proc/net. */
function socketsOnPort(port: number, transport: "udp" | "tcp"): Map<string, number> {
  const sockets = new Map<string, number>();
  for (const file of [`/proc/net/${transport}`, `/proc/net/${transport}6`]) {
    let text: string;
    try {
      text = NodeFS.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    // sl, local address, remote address, state, queues, timer, retransmits, uid, timeout, inode.
    for (const line of text.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      const local = fields[1]?.split(":").at(-1);
      if (local !== undefined && fields[9] && Number.parseInt(local, 16) === port)
        sockets.set(fields[9], Number(fields[7]));
    }
  }
  return sockets;
}

function socketHolders(
  port: number,
  transport: "udp" | "tcp",
): Pick<LookupRecord, "holders" | "unheld"> {
  const sockets = socketsOnPort(port, transport);
  const holders = new Set<number>();
  const held = new Set<string>();
  if (sockets.size > 0)
    for (const entry of NodeFS.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      let fds: Array<string>;
      try {
        fds = NodeFS.readdirSync(`/proc/${entry}/fd`);
      } catch {
        continue;
      }
      for (const fd of fds) {
        let link: string;
        try {
          link = NodeFS.readlinkSync(`/proc/${entry}/fd/${fd}`);
        } catch {
          continue;
        }
        const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
        if (inode !== undefined && sockets.has(inode)) {
          holders.add(Number(entry));
          held.add(inode);
        }
      }
    }
  const uid = process.getuid?.();
  const unheld =
    sockets.size === 0 || [...sockets].some(([inode, owner]) => owner === uid && !held.has(inode));
  return { holders: [...holders], unheld };
}

function forwardUdp(upstream: string, message: Buffer): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const socket = NodeDgram.createSocket(NodeNet.isIPv6(upstream) ? "udp6" : "udp4");
    let settled = false;
    const done = (reply: Buffer | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      resolve(reply);
    };
    const timer = setTimeout(() => done(undefined), 5_000);
    socket.on("message", (reply) => done(reply));
    socket.on("error", () => done(undefined));
    socket.send(message, 53, upstream);
  });
}

function forwardTcp(upstream: string, message: Buffer): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const socket = NodeNet.connect(53, upstream);
    let buffer = Buffer.alloc(0);
    const done = (reply: Buffer | undefined) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(reply);
    };
    const timer = setTimeout(() => done(undefined), 5_000);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= 2 && buffer.length >= 2 + buffer.readUInt16BE(0))
        done(buffer.subarray(2, 2 + buffer.readUInt16BE(0)));
    });
    socket.on("error", () => done(undefined));
    socket.on("close", () => done(undefined));
    const length = Buffer.alloc(2);
    length.writeUInt16BE(message.length);
    socket.write(Buffer.concat([length, message]));
  });
}

async function answer(
  upstream: string,
  message: Buffer,
  port: number,
  transport: "udp" | "tcp",
): Promise<Buffer | undefined> {
  let query: DnsMessage;
  try {
    query = parseDnsMessage(message);
  } catch {
    log(`The recorder got a DNS message it can't read, over ${transport}; dropped it.`);
    return undefined;
  }
  const record: LookupRecord = {
    time: Date.now() / 1000,
    port,
    transport,
    ...socketHolders(port, transport),
    query,
  };
  records.push(record);
  // RFC 6761: .invalid never resolves, so the canary's lookup stays here.
  if (query.questions.some((question) => /(^|\.)invalid$/.test(question.name)))
    return Buffer.from(dnsErrorResponse(message, 3));
  const reply = await (transport === "udp" ? forwardUdp : forwardTcp)(upstream, message);
  if (reply !== undefined) {
    try {
      record.response = parseDnsMessage(reply);
    } catch {
      // The answer still goes back; only its addresses go unrecorded.
    }
  }
  return reply;
}

async function startRecorder(upstream: string): Promise<() => Promise<void>> {
  const udp = NodeDgram.createSocket("udp4");
  let open = true;
  udp.on("message", (message, peer) => {
    void answer(upstream, message, peer.port, "udp").then((reply) => {
      if (reply !== undefined && open) udp.send(reply, peer.port, peer.address);
    });
  });
  const tcp = NodeNet.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2 && buffer.length >= 2 + buffer.readUInt16BE(0)) {
        const message = buffer.subarray(2, 2 + buffer.readUInt16BE(0));
        buffer = buffer.subarray(2 + message.length);
        void answer(upstream, Buffer.from(message), socket.remotePort ?? 0, "tcp").then((reply) => {
          if (reply === undefined || socket.destroyed) return;
          const length = Buffer.alloc(2);
          length.writeUInt16BE(reply.length);
          socket.write(Buffer.concat([length, reply]));
        });
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    udp.once("error", reject);
    udp.bind(53, options.resolver, () => resolve());
  });
  await new Promise<void>((resolve, reject) => {
    tcp.once("error", reject);
    tcp.listen(53, options.resolver, () => resolve());
  });
  return async () => {
    open = false;
    udp.close();
    await new Promise((resolve) => tcp.close(resolve));
  };
}

// The machine's resolver settings, pointed at the recorder while the check runs.

function redirectDns(upstream: string): () => void {
  // Most runners link resolv.conf to systemd-resolved's stub; some ship it as a plain file, which
  // moves aside and back.
  const target = NodeFS.lstatSync(RESOLV_CONF).isSymbolicLink()
    ? NodeFS.readlinkSync(RESOLV_CONF)
    : undefined;
  const ours = NodePath.join(options.work, "resolv.conf");
  NodeFS.writeFileSync(ours, `nameserver ${options.resolver}\n`);
  sudo("install", "-m", "644", ours, RESOLV_OURS);
  if (target === undefined) sudo("cp", "-p", RESOLV_CONF, RESOLV_SAVED);
  sudo("ln", "-sfn", RESOLV_OURS, RESOLV_CONF);
  // nss-resolve asks systemd-resolved over its own socket, past resolv.conf.
  const nsswitch = NodeFS.readFileSync(NSSWITCH_CONF, "utf8");
  const boundNsswitch = /^hosts:.*\bresolve\b/m.test(nsswitch);
  if (boundNsswitch) {
    const copy = NodePath.join(options.work, "nsswitch.conf");
    NodeFS.writeFileSync(copy, nsswitch.replace(/^hosts:.*$/m, "hosts: files dns"));
    NodeFS.chmodSync(copy, 0o644);
    sudo("mount", "--bind", copy, NSSWITCH_CONF);
  }
  log(
    `Lookups go through the recorder at ${options.resolver}, then ${upstream}; ${RESOLV_CONF} was ${target === undefined ? "a plain file" : `a link to ${target}`}.`,
  );
  return () => {
    if (boundNsswitch) sudo("umount", NSSWITCH_CONF);
    if (target === undefined) sudo("mv", "-f", RESOLV_SAVED, RESOLV_CONF);
    else sudo("ln", "-sfn", target, RESOLV_CONF);
    sudo("rm", "-f", RESOLV_OURS);
  };
}

// The app's processes: each starts under strace, with a fresh home and an environment that holds no
// credentials, only what a desktop session would.

function appEnv(home: string): Record<string, string> {
  for (const dir of [".config", ".local/share", ".local/state", ".cache", "tmp"])
    NodeFS.mkdirSync(NodePath.join(home, dir), { recursive: true });
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    SHELL: "/bin/bash",
    TMPDIR: NodePath.join(home, "tmp"),
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
    XDG_DATA_HOME: NodePath.join(home, ".local/share"),
    XDG_STATE_HOME: NodePath.join(home, ".local/state"),
    XDG_CACHE_HOME: NodePath.join(home, ".cache"),
  };
  for (const name of ["USER", "LOGNAME", "DISPLAY", "XAUTHORITY"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function seedHome(name: string): { home: string; t3Home: string } {
  const home = NodePath.join(options.work, name);
  const t3Home = NodePath.join(home, ".t3");
  NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
  NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
  return { home, t3Home };
}

const traceFile = (name: string) => NodePath.join(options.artifactsDir, `${name}.strace`);

function spawnTraced(
  name: string,
  command: string,
  args: ReadonlyArray<string>,
  env: Record<string, string>,
): NodeChildProcess.ChildProcess {
  return NodeChildProcess.spawn(
    "strace",
    [...STRACE_ARGS, "-o", traceFile(name), "--", command, ...args],
    // A new user's own folder, not this checkout, which the server would take for a project.
    { env, cwd: env.HOME, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
}

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

// Pairing links carry a one-time token; keep it out of the saved logs.
function saveOutput(
  child: NodeChildProcess.ChildProcess,
  name: string,
  onLine?: (line: string) => void,
) {
  const file = NodeFS.createWriteStream(NodePath.join(options.artifactsDir, `${name}.log`));
  for (const stream of [child.stdout, child.stderr]) {
    let pending = "";
    stream?.on("data", (chunk: Buffer) => {
      pending += chunk.toString();
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        onLine?.(line);
        file.write(`${line.replace(/([?&#]token=)[^\s&#]+/g, "$1<redacted>")}\n`);
      }
    });
  }
  child.once("exit", () => file.end());
}

function waitForLine(
  child: NodeChildProcess.ChildProcess,
  name: string,
  pattern: RegExp,
  what: string,
  onLine?: (line: string) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${what} didn't show within ${STEP_TIMEOUT_MS}ms.`)),
      STEP_TIMEOUT_MS,
    );
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`${name} exited (code ${code}, signal ${signal}) before ${what} showed.`));
    });
    saveOutput(child, name, (line) => {
      onLine?.(line);
      const match = pattern.exec(line);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
  });
}

async function stop(child: NodeChildProcess.ChildProcess | undefined) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    return;
  }
  await Promise.race([exited, NodeTimersPromises.setTimeout(10_000, undefined, { ref: false })]);
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });
}

// The main screens, opened the way a new user would look around, then the seeded thread, left open.

async function openScreens(page: Page, label: string): Promise<void> {
  // Locators, not an element handle, as the pairing link can navigate once more under one.
  const mounted = async () => {
    await page
      .locator("#root > :not(#boot-shell), #boot-error-reload")
      .first()
      .waitFor({ timeout: STEP_TIMEOUT_MS });
    if ((await page.locator("#boot-error-reload").count()) > 0)
      throw new Error(
        `The ${label} client showed its boot error at ${new URL(page.url()).pathname}.`,
      );
  };
  await mounted();
  const thread = page.locator("li[data-thread-item]", { hasText: THREAD_TITLE });
  await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
  await thread.click();
  await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });
  const threadUrl = page.url();
  for (const screen of SCREENS) {
    await page.goto(new URL(screen, threadUrl).href, { timeout: STEP_TIMEOUT_MS });
    await mounted();
    await NodeTimersPromises.setTimeout(3_000);
    log(`${label}: opened ${screen}.`);
  }
  await page.goto(threadUrl, { timeout: STEP_TIMEOUT_MS });
  await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function screenshot(page: Page | undefined, name: string) {
  await page
    ?.screenshot({ path: NodePath.join(options.artifactsDir, `${name}.png`), timeout: 10_000 })
    .catch(() => {});
}

async function runWeb(children: Array<NodeChildProcess.ChildProcess>): Promise<void> {
  const { home, t3Home } = seedHome("web");
  const env = appEnv(home);
  const port = await freePort();
  const serverBin = NodePath.join(root, "apps/server/dist/bin.mjs");
  const server = spawnTraced(
    "server",
    process.execPath,
    [
      serverBin,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-browser",
      "--base-dir",
      t3Home,
    ],
    env,
  );
  children.push(server);
  const pairingUrl = await waitForLine(server, "server", /pairingUrl:\s*(\S+)/, "the pairing link");
  log("web: the server is up.");

  const wrapper = NodePath.join(options.work, "browser.sh");
  NodeFS.writeFileSync(
    wrapper,
    `#!/bin/sh\nexec strace ${STRACE_ARGS.map(quote).join(" ")} -o ${quote(traceFile("browser"))} -- ${quote(options.browser)} "$@"\n`,
    { mode: 0o755 },
  );
  let browser: Browser | undefined;
  let page: Page | undefined;
  try {
    browser = await chromium.launch({ executablePath: wrapper, env, timeout: STEP_TIMEOUT_MS });
    page = await browser.newPage();
    await page.goto(pairingUrl, { timeout: STEP_TIMEOUT_MS });
    await openScreens(page, "web");
    log(`web: idle on the seeded thread for ${options.idleMs / 1000}s.`);
    await NodeTimersPromises.setTimeout(options.idleMs);
    await stillUp("web", server, browser, page);
  } catch (error) {
    await screenshot(page, "web");
    throw error;
  } finally {
    await browser?.close().catch(() => {});
  }
}

// The idle only counts if the app ran through it: a crash would skip what it does later.
async function stillUp(
  leg: string,
  child: NodeChildProcess.ChildProcess,
  browser: Browser,
  page: Page,
): Promise<void> {
  // strace -f outlives the app while anything the app started still runs, so look for the app
  // itself: strace's one child, gone from its children once it exits.
  let tracee = "";
  try {
    tracee = NodeFS.readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, "utf8").trim();
  } catch {}
  if (child.exitCode !== null || child.signalCode !== null || tracee === "")
    throw new Error(
      `${leg}: the app exited during the idle (${child.exitCode ?? child.signalCode ?? "strace still tracing what it started"}).`,
    );
  const showing = await page
    .evaluate(() => document.querySelector("#root") !== null)
    .catch(() => false);
  if (!browser.isConnected() || page.isClosed() || !showing)
    throw new Error(`${leg}: the window closed or stopped showing the app during the idle.`);
}

// The desktop app's window, among the splash, the preview browser's pages and the like.
async function appWindow(pages: () => Array<Page>): Promise<Page> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const page of pages()) {
      const isApp = await page
        .evaluate(() => document.querySelector("#root") !== null)
        .catch(() => false);
      if (isApp) return page;
    }
    await NodeTimersPromises.setTimeout(500);
  }
  const seen = pages().map((page) => {
    const url = URL.parse(page.url());
    return url ? `${url.protocol}//${url.host}${url.pathname}` : "?";
  });
  throw new Error(
    `No desktop window showed the app within ${STEP_TIMEOUT_MS}ms; pages: ${seen.join(", ")}.`,
  );
}

async function runDesktop(children: Array<NodeChildProcess.ChildProcess>): Promise<void> {
  const { home, t3Home } = seedHome("desktop");
  const env = { ...appEnv(home), T3CODE_HOME: t3Home };
  const app = spawnTraced(
    "desktop",
    options.electron!,
    [NodePath.resolve(options.app!), "--no-sandbox", "--remote-debugging-port=0"],
    env,
  );
  children.push(app);
  const spellcheck: Array<string> = [];
  const endpoint = await waitForLine(
    app,
    "desktop",
    /DevTools listening on (ws:\/\/\S+)/,
    "DevTools",
    (line) => {
      if (/spellcheck dictionary (loaded|missing)/.test(line)) spellcheck.push(line);
    },
  );
  let browser: Browser | undefined;
  let page: Page | undefined;
  try {
    browser = await chromium.connectOverCDP(endpoint, { timeout: STEP_TIMEOUT_MS });
    const context = browser.contexts()[0];
    if (!context) throw new Error("The desktop app exposed no browser context over DevTools.");
    page = await appWindow(context.pages.bind(context));
    await openScreens(page, "desktop");
    log(`desktop: idle on the seeded thread for ${options.idleMs / 1000}s.`);
    await NodeTimersPromises.setTimeout(options.idleMs);
    await stillUp("desktop", app, browser, page);
    checkSpellcheck(home, spellcheck);
  } catch (error) {
    await screenshot(page, "desktop");
    throw error;
  } finally {
    await browser?.close().catch(() => {});
  }
}

// The checker loads its dictionary as the app starts, which off macOS would go to Google without
// the app's own; the run counts only if it loaded one, from the copy of the bundled file.
function checkSpellcheck(home: string, lines: ReadonlyArray<string>): void {
  const bundle = NodePath.join(NodePath.resolve(options.app!), "resources/dictionaries");
  const config = NodePath.join(home, ".config");
  const copies = NodeFS.readdirSync(config).flatMap((dir) => {
    const folder = NodePath.join(config, dir, "Dictionaries");
    return NodeFS.existsSync(folder)
      ? NodeFS.readdirSync(folder).map((file) => NodePath.join(folder, file))
      : [];
  });
  const dictionaries = copies.filter((file) => file.endsWith(".bdic"));
  // Each copy must be the bundle's own file; one the bundle lacks counts as different.
  const sameAsBundle = (copy: string) => {
    const bundled = NodePath.join(bundle, NodePath.basename(copy));
    return (
      NodeFS.existsSync(bundled) && NodeFS.readFileSync(copy).equals(NodeFS.readFileSync(bundled))
    );
  };
  if (
    !lines.some((line) => line.includes("spellcheck dictionary loaded")) ||
    lines.some((line) => line.includes("spellcheck dictionary missing")) ||
    dictionaries.length === 0 ||
    !dictionaries.every(sameAsBundle)
  )
    throw new Error(
      `desktop: the spellchecker didn't load a bundled dictionary (log: ${lines.join(" | ") || "none"}; copies: ${copies.join(", ") || "none"}).`,
    );
  for (const copy of dictionaries)
    log(`desktop: spellcheck loaded ${NodePath.relative(home, copy)}, the bundle's own file.`);
}

async function runCanary(): Promise<void> {
  const canary = spawnTraced(
    "canary",
    "getent",
    ["ahosts", CANARY],
    appEnv(NodePath.join(options.work, "canary")),
  );
  saveOutput(canary, "canary");
  await new Promise((resolve) => canary.once("exit", resolve));
}

// The report.

// Read in chunks, keeping only the lines the parser uses: tracing sends logs every IPC message too.
function readTrace(name: string): TraceLog | undefined {
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(traceFile(name), "r");
    const decoder = new NodeStringDecoder.StringDecoder("utf8");
    const buffer = Buffer.alloc(1 << 24);
    const kept: Array<string> = [];
    let rest = "";
    for (let read; (read = NodeFS.readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
      const lines = (rest + decoder.write(buffer.subarray(0, read))).split("\n");
      rest = lines.pop()!;
      for (const line of lines) if (keepTraceLine(line)) kept.push(line);
    }
    kept.push(rest + decoder.end());
    return parseTraceLog(kept.join("\n"));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) NodeFS.closeSync(fd);
  }
}

function summarize(observed: ReadonlyArray<Observed>, problems: ReadonlyArray<string>): string {
  const rows = observed.map(
    (entry) =>
      `| \`${entry.host}\` | ${entry.kinds.join(", ")} | ${entry.processes.map((p) => `\`${p}\``).join("<br>")} | ${entry.problem ?? entry.audit?.join(", ") ?? ""} |`,
  );
  return [
    "## What the built app connected to",
    "",
    problems.length > 0
      ? problems.map((problem) => `- ${problem}`).join("\n")
      : "No unlisted hosts.",
    "",
    "| Host | What | Processes | Audit entries, or the problem |",
    "| --- | --- | --- | --- |",
    ...(rows.length > 0 ? rows : ["| (none) | | | |"]),
    "",
  ].join("\n");
}

function report(): number {
  const inventory = JSON.parse(
    NodeFS.readFileSync(NodePath.join(root, INVENTORY_PATH), "utf8"),
  ) as Inventory;
  const problems: Array<string> = [];
  const canary = readTrace("canary");
  const apps = ["server", "browser", ...(options.electron ? ["desktop"] : [])].map((name) => ({
    name,
    trace: readTrace(name),
  }));

  // The canary proves the pipeline: its lookup reached the recorder and was tied to its process.
  if (
    !records.some(
      (r) =>
        r.query.questions.some((q) => q.name === CANARY) &&
        r.holders.some((pid) => canary?.pids.has(pid)),
    )
  )
    problems.push(
      `The recorder didn't tie the canary's lookup of ${CANARY} to the canary's process, so lookups can't be checked.`,
    );
  for (const { name, trace } of apps) {
    if (!trace || trace.pids.size === 0)
      problems.push(`No strace log for the ${name}'s processes.`);
    else if (name !== "server" && trace.connects.length === 0)
      problems.push(`The ${name}'s strace log shows no connections, not even to its own server.`);
  }

  const owner = (pid: number) => apps.find(({ trace }) => trace?.pids.has(pid))?.trace;
  const lookups: Array<Lookup> = [];
  const responses: Array<DnsMessage> = [];
  // The app process whose trace shows it sending to the recorder from a port, about when it asked.
  // A socket not yet bound has no port in its trace (a TCP one at connect, a UDP one sending its
  // first datagram), so any such app connect over TCP, or send over UDP, about then counts.
  const sender = (port: number, transport: "udp" | "tcp", time: number) =>
    apps
      .flatMap(({ trace }) => trace?.connects ?? [])
      .find(
        (connect) =>
          (transport === "tcp"
            ? connect.protocol === "TCP"
            : connect.localPort === port || (connect.sent && connect.localPort === undefined)) &&
          connect.address === options.resolver &&
          connect.port === 53 &&
          Math.abs(connect.time - time) < 5,
      )?.pid;
  for (const { holders, unheld, query, response, time, port, transport } of records) {
    // The app's lookup when an app process holds a socket on the port, or its trace shows it sending
    // from there; failing that, one of this user's that nobody holds was let go of too soon;
    // anything else is the runner's own.
    const pid =
      holders.find((holder) => owner(holder) !== undefined) ?? sender(port, transport, time);
    if (pid === undefined) {
      if (unheld)
        for (const question of query.questions)
          problems.push(
            `${question.name}: looked up by a process that let go of its socket before its answer, so the recorder couldn't tell whose it was.`,
          );
      continue;
    }
    const trace = owner(pid)!;
    for (const question of query.questions)
      lookups.push({ name: question.name, process: trace.describe(pid, time) });
    if (response) responses.push(response);
  }
  const connections: Array<Connection> = apps.flatMap(({ trace }) =>
    (trace?.connects ?? []).map((connect) => ({
      address: connect.address,
      port: connect.port,
      protocol: connect.protocol,
      sent: connect.sent,
      failed: connect.failed,
      process: trace!.describe(connect.pid, connect.time),
    })),
  );
  const observed = compareWithInventory({
    inventory,
    lookups,
    connections,
    names: namesByAddress(responses),
    machineNames: new Set([NodeOS.hostname().toLowerCase()]),
  });
  for (const entry of observed)
    if (entry.problem)
      problems.push(
        `${entry.host} (${entry.kinds.join(", ")}) by ${entry.processes.join("; ")}: ${entry.problem}`,
      );

  NodeFS.writeFileSync(
    NodePath.join(options.artifactsDir, "report.json"),
    JSON.stringify({ observed, problems }, null, 2),
  );
  console.log(
    `\nLookups by the app's processes: ${lookups.length}; connections: ${connections.length}.`,
  );
  console.log(
    `Other processes' lookups the recorder forwarded: ${records.length - lookups.length}.`,
  );
  for (const entry of observed)
    console.log(
      `  ${entry.host}  [${entry.kinds.join(", ")}]  ${entry.processes.join("; ")}  ${entry.problem ?? `audit ${entry.audit?.join(", ")}`}`,
    );
  if (process.env.GITHUB_STEP_SUMMARY)
    NodeFS.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summarize(observed, problems));
  for (const problem of problems) console.log(`::error::${problem}`);
  if (problems.length > 0) {
    console.log(
      "\nA host the app contacts must be in docs/privacy/outbound-hosts.json with the audit entries that cover it\n" +
        "(docs/privacy/outbound-connections.md); a new one goes to the owner before it's listed.",
    );
    return 1;
  }
  console.log("\nEvery host the app's processes looked up or connected to is listed as contacted.");
  return 0;
}

async function main() {
  options = parseOptions();
  let ran = false;
  const children: Array<NodeChildProcess.ChildProcess> = [];
  let restoreDns: (() => void) | undefined;
  let stopRecorder: (() => Promise<void>) | undefined;
  try {
    const servers = NodeFS.existsSync(RESOLVED_UPSTREAMS) ? RESOLVED_UPSTREAMS : RESOLV_CONF;
    const upstream = /^nameserver\s+(\S+)/m.exec(NodeFS.readFileSync(servers, "utf8"))?.[1];
    if (upstream === undefined) throw new Error(`${servers} names no nameserver.`);
    stopRecorder = await startRecorder(upstream);
    restoreDns = redirectDns(upstream);
    await runCanary();
    const legs = [runWeb(children), ...(options.electron ? [runDesktop(children)] : [])];
    const failures = (await Promise.allSettled(legs)).flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    for (const failure of failures)
      console.log(
        `::error::The check couldn't run the app: ${failure instanceof Error ? failure.message : failure}`,
      );
    ran = failures.length === 0;
  } catch (error) {
    console.log(
      `::error::The check couldn't start: ${error instanceof Error ? error.message : error}`,
    );
  } finally {
    await Promise.all(children.map(stop));
    try {
      restoreDns?.();
    } catch (error) {
      console.log(`::error::Couldn't restore ${RESOLV_CONF}: ${error}`);
      ran = false;
    }
    await stopRecorder?.();
    // The report still shows what the app reached before a failure.
    process.exitCode = report() === 0 && ran ? 0 : 1;
    NodeFS.rmSync(options.work, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main) await main();
