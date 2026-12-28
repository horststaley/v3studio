// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers, effecttsgo/global-date -- A one-shot CI check that drives an emulator through adb.
// Runs the Android app in a running emulator as a new user would, with no account signed in: pairs it
// by typing the address and code of a server started here, opens the main screens, then idles. A
// helper app, made device owner, turns on Android's network log, which names the package behind each
// DNS lookup; iptables copies the first packet of each flow the app's uid sends to the device's
// tcpdump. Fails on a host the app looked up or reached that docs/privacy/outbound-hosts.json doesn't
// list as contacted. Fork CI's Android Connections job runs it on a fresh emulator: it takes root,
// changes iptables and makes the helper device owner, so don't run it on your own device.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

import {
  compareWithInventory,
  formatReport,
  parseFlows,
  parseNetworkLog,
  type NetworkEvent,
} from "./lib/android-connections.ts";
import { INVENTORY_PATH, type Inventory } from "./lib/privacy-check.ts";

const root = NodePath.resolve(import.meta.dirname, "..");
const FIXTURE_DB = NodePath.join(import.meta.dirname, "fixtures/desktop-launch/statev2.sqlite");
const THREAD_TITLE = "Release launch check";
const THREAD_MESSAGE = "The release opens and shows this thread.";
const HELPER = "com.example.netlog";
const CANARY = "connection-check.invalid";
// The emulator reaches the machine it runs on at this address.
const HOST_ALIAS = "10.0.2.2";
const STEP_TIMEOUT_MS = 60_000;
// How long the QR scanner stays open, for ML Kit to do what it does while scanning.
const SCANNER_MS = 90_000;
const WINDOW_DUMP = "/data/local/tmp/window.xml";

interface Options {
  readonly apk: string;
  readonly helper: string;
  readonly server: string;
  readonly idleMs: number;
  readonly artifactsDir: string;
  readonly work: string;
}

function parseOptions(): Options {
  const { values } = NodeUtil.parseArgs({
    options: {
      apk: { type: "string" },
      helper: { type: "string" },
      server: { type: "string" },
      "idle-seconds": { type: "string", default: "330" },
      "artifacts-dir": { type: "string", default: "android-connection-check" },
    },
  });
  if (!values.apk || !values.helper || !values.server)
    throw new Error(
      "Usage: android-connection-check.ts --apk <app.apk> --helper <netlog.apk> --server <v3studio>\n" +
        "  [--idle-seconds <n>] [--artifacts-dir <dir>]",
    );
  const artifactsDir = NodePath.resolve(values["artifacts-dir"]);
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  return {
    apk: NodePath.resolve(values.apk),
    helper: NodePath.resolve(values.helper),
    server: NodePath.resolve(values.server),
    idleMs: Number(values["idle-seconds"]) * 1000,
    artifactsDir,
    work: NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-connection-check-")),
  };
}

const options = parseOptions();
const log = (message: string) => console.log(`[android-connection-check] ${message}`);
const sleep = (ms: number) => NodeTimersPromises.setTimeout(ms);
// The pairing code is a credential until it's used; keep it out of everything saved.
const secrets: Array<string> = [];
const redact = (text: string) =>
  secrets.reduce((out, secret) => out.replaceAll(secret, "<redacted>"), text);
// `v3studio serve` also prints the pairing link as a QR code in block characters.
const withoutQrCode = (text: string) =>
  text.replaceAll(/^[ █▀▄]*[█▀▄][ █▀▄]*$/gmu, "<QR code redacted>");

function adb(args: ReadonlyArray<string>, timeout = STEP_TIMEOUT_MS): string {
  return NodeChildProcess.execFileSync("adb", args, {
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
const shell = (command: string, timeout?: number) => adb(["shell", command], timeout);

/**
 * Restarts the emulator's adbd as root. Just after boot adbd can drop the connection that asks for it
 * ("unable to connect for root: closed"), so this waits for the device and asks again, up to 5 times
 * within about 2 minutes. Nothing the check looks at has started yet.
 */
async function becomeRoot() {
  const attempts = 5;
  const deadline = Date.now() + 2 * STEP_TIMEOUT_MS;
  for (let attempt = 1; ; attempt += 1) {
    try {
      adb(["wait-for-device"], 20_000);
      adb(["root"], 20_000);
      adb(["wait-for-device"], 20_000);
      const uid = shell("id -u", 20_000).trim();
      if (uid !== "0") throw new Error(`the device's shell still runs as uid ${uid}`);
      log(`adbd runs as root (try ${attempt} of ${attempts}).`);
      return;
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error))
        .trim()
        .replaceAll(/\s*\n\s*/g, ": ");
      if (attempt >= attempts || Date.now() > deadline)
        throw new Error(`adb root failed on try ${attempt} of ${attempts}: ${reason}`, {
          cause: error,
        });
      log(`adb root failed on try ${attempt} of ${attempts}, trying again in 5 s: ${reason}`);
      await sleep(5000);
    }
  }
}

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

function appPackage(apk: string): string {
  const tools = NodePath.join(process.env.ANDROID_HOME ?? "", "build-tools");
  const latest = NodeFS.readdirSync(tools).toSorted((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
  const aapt2 = NodePath.join(tools, latest.at(-1) ?? "", "aapt2");
  const badging = NodeChildProcess.execFileSync(aapt2, ["dump", "badging", apk], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const name = /^package: name='([^']+)'/.exec(badging)?.[1];
  if (!name) throw new Error(`No package name in ${apk}'s badging.`);
  return name;
}

// The server, as a user starts it: `v3studio serve`, on a fresh home holding the seeded thread.

let serverOutput = "";

async function freePort(): Promise<number> {
  const server = NodeNet.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startServer(children: Array<NodeChildProcess.ChildProcess>) {
  const home = NodePath.join(options.work, "home");
  const baseDir = NodePath.join(home, ".t3");
  NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });
  NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(baseDir, "userdata/statev2.sqlite"));
  const port = await freePort();
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
    XDG_DATA_HOME: NodePath.join(home, ".local/share"),
    XDG_STATE_HOME: NodePath.join(home, ".local/state"),
    XDG_CACHE_HOME: NodePath.join(home, ".cache"),
  };
  // Loopback only: the emulator reaches it through HOST_ALIAS, nothing else can.
  const server = NodeChildProcess.spawn(
    options.server,
    ["serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", baseDir],
    { env, cwd: home, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  children.push(server);
  const code = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("The server printed no pairing code within 60 s.")),
      STEP_TIMEOUT_MS,
    );
    server.on("exit", (status) =>
      reject(new Error(`The server exited (${status}) before it was ready.`)),
    );
    for (const stream of [server.stdout, server.stderr]) {
      stream?.on("data", (chunk: Buffer) => {
        serverOutput += chunk.toString();
        const token = /^Token:\s*(\S+)/m.exec(serverOutput)?.[1];
        if (token !== undefined && !secrets.includes(token)) {
          secrets.push(token);
          clearTimeout(timer);
          resolve(token);
        }
      });
    }
  });
  log(`the server is up on port ${port}.`);
  return { port, code };
}

// The screen, read through uiautomator's dump of the view hierarchy.

interface UiNode {
  readonly text: string;
  readonly desc: string;
  readonly id: string;
  readonly className: string;
  readonly bounds: readonly [number, number, number, number];
}

const attribute = (attrs: string, name: string) =>
  (new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? "")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

function parseUi(xml: string): Array<UiNode> {
  return Array.from(xml.matchAll(/<node ([^>]*?)\/?>/g), (match) => {
    const attrs = match[1]!;
    const bounds = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(attribute(attrs, "bounds"));
    return {
      text: attribute(attrs, "text"),
      desc: attribute(attrs, "content-desc"),
      id: attribute(attrs, "resource-id"),
      className: attribute(attrs, "class"),
      bounds: bounds
        ? ([1, 2, 3, 4].map((i) => Number(bounds[i])) as unknown as UiNode["bounds"])
        : [0, 0, 0, 0],
    };
  });
}

let lastXml = "";
async function readScreen(): Promise<Array<UiNode>> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // Not /sdcard, which other apps can read: the dump holds the Code field as typed.
      shell(`uiautomator dump ${WINDOW_DUMP}`, 30_000);
      lastXml = adb(["exec-out", "cat", WINDOW_DUMP]);
      return parseUi(lastXml);
    } catch (error) {
      // An animating screen can keep uiautomator from settling; try again.
      if (attempt >= 5) throw error;
      await sleep(1000);
    }
  }
}

let shot = 0;
// While the pairing form holds the code, screens are saved as redacted dumps only.
let codeOnScreen = false;
function saveScreen(name: string) {
  shot += 1;
  const base = NodePath.join(options.artifactsDir, `${String(shot).padStart(2, "0")}-${name}`);
  // The Code field's text, whole or as typed so far, never leaves the run.
  const xml = redact(lastXml).replaceAll(
    /text="[^"]*"([^>]*content-desc="Code")/g,
    'text="<redacted>"$1',
  );
  NodeFS.writeFileSync(`${base}.xml`, xml);
  if (codeOnScreen) return;
  try {
    NodeFS.writeFileSync(
      `${base}.png`,
      NodeChildProcess.execFileSync("adb", ["exec-out", "screencap", "-p"], {
        timeout: 30_000,
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  } catch {
    // A screenshot is evidence only.
  }
}

type Matcher = RegExp;
const matches = (node: UiNode, matcher: Matcher) =>
  matcher.test(node.text) || matcher.test(node.desc);
const center = (node: UiNode) => ({
  x: Math.round((node.bounds[0] + node.bounds[2]) / 2),
  y: Math.round((node.bounds[1] + node.bounds[3]) / 2),
});

// Android's permission prompts, answered as a user who wants the feature would.
const ALLOW_IDS =
  /^com\.android\.permissioncontroller:id\/permission_allow_(foreground_only_)?button$/;

async function answerPrompts(nodes: ReadonlyArray<UiNode>): Promise<boolean> {
  const allow = nodes.find((node) => ALLOW_IDS.test(node.id));
  if (allow === undefined) return false;
  log(`allowing Android's prompt (${allow.text}).`);
  tapNode(allow);
  await sleep(1500);
  return true;
}

function tapNode(node: UiNode) {
  const { x, y } = center(node);
  shell(`input tap ${x} ${y}`);
}

async function waitFor(
  what: string,
  matcher: Matcher,
  timeoutMs = STEP_TIMEOUT_MS,
): Promise<UiNode> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const nodes = await readScreen();
    const node = nodes.find((candidate) => matches(candidate, matcher));
    if (node !== undefined) return node;
    if (await answerPrompts(nodes)) continue;
    if (Date.now() > deadline) {
      saveScreen(`missing-${what.replaceAll(/\W+/g, "-")}`);
      throw new Error(`The app showed no ${what} within ${timeoutMs / 1000} s.`);
    }
    await sleep(1000);
  }
}

async function tap(what: string, matcher: Matcher, timeoutMs?: number) {
  const node = await waitFor(what, matcher, timeoutMs);
  log(`tapping ${what}.`);
  tapNode(node);
  await sleep(1500);
}

/** Taps it when the screen shows it, and says so when it doesn't: for screens a change may rename. */
async function tapIfShown(what: string, matcher: Matcher): Promise<boolean> {
  const nodes = await readScreen();
  const node = nodes.find((candidate) => matches(candidate, matcher));
  if (node === undefined) {
    log(`no ${what} on this screen; skipped.`);
    saveScreen(`no-${what.replaceAll(/\W+/g, "-")}`);
    return false;
  }
  log(`tapping ${what}.`);
  tapNode(node);
  await sleep(2500);
  return true;
}

function back() {
  shell("input keyevent KEYCODE_BACK");
}

const appRunning = (pkg: string) => shell(`pidof ${pkg} || true`).trim() !== "";

/**
 * Stops every process of the app, so nothing it does lands after the recorders stop: a timer firing then would
 * reach no record and pass unseen.
 */
async function stopApp(pkg: string) {
  shell(`am force-stop ${pkg}`);
  const processes = () =>
    shell(`ps -A -o NAME | grep -E '^${pkg.replaceAll(".", "\\.")}(:|$)' || true`).trim();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (processes() === "") return;
    await sleep(500);
  }
  throw new Error(`${pkg} still runs after force-stop: ${processes()}`);
}

// The helper and Android's network log.

async function startNetworkLog() {
  adb(["install", "-r", options.helper], 120_000);
  // Play services may hold an account for a while after boot, which bars a device owner.
  for (let attempt = 1; ; attempt += 1) {
    try {
      log(shell(`dpm set-device-owner ${HELPER}/.Admin`).trim());
      break;
    } catch (error) {
      if (attempt >= 12) throw error;
      await sleep(10_000);
    }
  }
  shell(`am start -W -n ${HELPER}/.Start`);
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (!readHelperLog().includes('"type":"started"')) {
    if (Date.now() > deadline) throw new Error("The network-log helper never started logging.");
    await sleep(1000);
  }
  log("Android's network log is on.");
}

function readHelperLog(): string {
  try {
    return adb(["exec-out", "run-as", HELPER, "cat", "files/network.jsonl"]);
  } catch {
    return "";
  }
}

/** Asks Android to hand over the log so far, and waits for the helper to write that batch. */
async function collectNetworkLog(): Promise<string> {
  const before = readHelperLog().split('"type":"batch"').length;
  const deadline = Date.now() + 2 * STEP_TIMEOUT_MS;
  for (;;) {
    // Android lets this through once every 10 s, and says how long to wait otherwise.
    log(`dpm force-network-logs: ${shell("dpm force-network-logs").trim()}`);
    await sleep(5000);
    const text = readHelperLog();
    if (text.split('"type":"batch"').length > before) return text;
    if (Date.now() > deadline) throw new Error("Android handed over no network log batch.");
    await sleep(6000);
  }
}

// The first packet of each flow the app's uid sends, which iptables copies to an NFLOG group and the
// device's tcpdump prints. Android's resolver sends the app's lookups from its own sockets, so they
// aren't here; the network log has them.

const NFLOG_GROUP = 5;

async function startFlowCapture(pkg: string, children: Array<NodeChildProcess.ChildProcess>) {
  const uid = /\buid:(\d+)/.exec(shell(`cmd package list packages -U ${pkg}`))?.[1];
  if (uid === undefined) throw new Error(`Android lists no uid for ${pkg}.`);
  for (const tool of ["iptables", "ip6tables"])
    shell(
      `${tool} -w -I OUTPUT 1 -m owner --uid-owner ${uid} -m conntrack --ctstate NEW -j NFLOG --nflog-group ${NFLOG_GROUP}`,
    );
  const capture = NodeChildProcess.spawn(
    "adb",
    ["exec-out", "tcpdump", "-q", "-n", "-tt", "-l", "-i", `nflog:${NFLOG_GROUP}`],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  children.push(capture);
  // exec-out has no stderr of its own: tcpdump's banner comes on stdout, before the flows.
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`tcpdump didn't start on nflog:${NFLOG_GROUP}: ${flowOutput}`)),
      30_000,
    );
    for (const stream of [capture.stdout, capture.stderr])
      stream.on("data", (chunk: Buffer) => {
        flowOutput += chunk.toString();
        if (flowOutput.includes("listening on")) {
          clearTimeout(timer);
          resolve();
        }
      });
    capture.on("exit", () => {
      if (flowCapture === "on") flowCapture = "died";
      reject(new Error(`tcpdump exited: ${flowOutput}`));
    });
  });
  flowCapture = "on";
  log(`recording the flows of ${pkg} (uid ${uid}).`);
}

let flowOutput = "";
let flowCapture: "off" | "on" | "stopped" | "died" = "off";

/** Stops tcpdump on the device, so it prints what it holds, and waits for the last lines. */
async function stopFlowCapture() {
  if (flowCapture !== "on") return;
  flowCapture = "stopped";
  shell("pkill -INT tcpdump || true");
  await sleep(3000);
}

/** Why the flows can't be trusted to hold every flow the app made, if they can't. */
function flowCaptureProblem(): string | undefined {
  if (flowCapture === "died") return "tcpdump stopped before the run ended.";
  if (flowCapture !== "stopped") return undefined;
  const dropped = /(\d+) packets? dropped by kernel/.exec(flowOutput)?.[1];
  if (dropped === undefined) return "tcpdump printed no totals when stopped.";
  if (dropped !== "0") return `tcpdump says the kernel dropped ${dropped} packets.`;
  return undefined;
}

// The app, used as a new user would.

/** Types into a field one character at a time, as a controlled input can drop keys sent in a burst. */
async function fillField(label: string, value: string) {
  const field = async () => {
    const node = (await readScreen()).find(
      (candidate) => candidate.className === "android.widget.EditText" && candidate.desc === label,
    );
    if (node === undefined) throw new Error(`The pairing form showed no ${label} field.`);
    return node;
  };
  for (let attempt = 1; ; attempt += 1) {
    const node = await field();
    tapNode(node);
    shell("input keyevent KEYCODE_MOVE_END");
    shell(`input keyevent ${Array.from({ length: 40 }, () => "KEYCODE_DEL").join(" ")}`);
    for (const character of value) {
      shell(`input text ${quote(character)}`);
      await sleep(150);
    }
    await sleep(500);
    if ((await field()).text === value) return;
    if (attempt >= 3) throw new Error(`The ${label} field didn't take what was typed.`);
  }
}

async function openPairingForm() {
  await tap("the Add environment button", /^(Add environment|Connect an environment)$/, 90_000);
  // The form can take a while to open, and the screen before it has a button of the same name.
  await waitFor("Scan QR code", /^Scan QR code$/);
}

async function openThread() {
  await tap("the seeded thread", new RegExp(`^${THREAD_TITLE}$`), 90_000);
  await waitFor("the seeded thread's message", new RegExp(THREAD_MESSAGE.replaceAll(".", "\\.")));
  await readScreen();
  saveScreen("thread");
}

async function useApp(pkg: string, server: { port: number; code: string }) {
  for (const setting of [
    "window_animation_scale",
    "transition_animation_scale",
    "animator_duration_scale",
  ])
    shell(`settings put global ${setting} 0`);
  shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
  await sleep(5000);

  await openPairingForm();
  saveScreen("pairing-form");

  // Before the QR scanner, not beside it: the app gives pairing's first request 10 s, and that request
  // first loads Android's WebView, which takes most of the 10 s while the camera keeps the emulator busy.
  await fillField("Address", `${HOST_ALIAS}:${server.port}`);
  codeOnScreen = true;
  await fillField("Code", server.code);
  await sleep(1000);
  await readScreen();
  saveScreen("pairing-filled");
  const submit = (await readScreen()).find(
    (node) => node.desc === "Add environment" && node.text === "",
  );
  if (submit !== undefined) tapNode(submit);
  else shell("input keyevent KEYCODE_ENTER");
  log("pairing.");
  const deadline = Date.now() + 90_000;
  // Reading the screen slows the emulator too, so let the app's 10 s pass first.
  await sleep(10_000);
  while ((await readScreen()).some((node) => matches(node, /^Or enter the address and code$/))) {
    if (Date.now() > deadline) {
      saveScreen("pairing-failed");
      throw new Error("The pairing form stayed open for 90 s.");
    }
    await sleep(2000);
  }
  codeOnScreen = false;
  log("paired.");

  await tap("the Chats tab", /^Chats$/);
  await openThread();

  // Voice input, which runs ML Kit's speech recognition.
  if (await tapIfShown("Start dictation", /^Start dictation$/)) {
    await answerPrompts(await readScreen());
    await sleep(10_000);
    await readScreen();
    saveScreen("dictation");
    if (!(await tapIfShown("Cancel dictation", /^Cancel dictation$/))) back();
    await sleep(1500);
  }
  back();
  await sleep(2000);

  for (const tab of ["Pulls", "Usage"]) {
    if (await tapIfShown(`the ${tab} tab`, new RegExp(`^${tab}$`))) {
      await sleep(3000);
      await readScreen();
      saveScreen(tab);
    }
  }
  await tap("the Settings tab", /^Settings$/);
  await readScreen();
  saveScreen("settings");
  for (const page of ["Environments", "General", "Voice", "Providers"]) {
    if (await tapIfShown(page, new RegExp(`^${page}$`))) {
      await sleep(2000);
      await readScreen();
      saveScreen(page);
      back();
      await sleep(1500);
    }
  }

  // The QR scanner, which runs ML Kit on the camera's frames: the emulator's camera shows no code.
  await tap("Environments", /^Environments$/);
  await openPairingForm();
  await tap("Scan QR code", /^Scan QR code$/);
  await waitFor("the camera running", /^Or enter the address and code$/);
  await sleep(SCANNER_MS);
  await readScreen();
  saveScreen("scanner");
  back();
  await sleep(1500);
  back();
  await sleep(1500);

  await tap("the Chats tab", /^Chats$/);
  await openThread();
  log(`idle on the seeded thread for ${options.idleMs / 1000} s.`);
  await sleep(options.idleMs);
  await readScreen();
  saveScreen("after-idle");
  if (!appRunning(pkg)) throw new Error("The app stopped while it idled.");
}

async function main(): Promise<number> {
  const inventory = JSON.parse(
    NodeFS.readFileSync(NodePath.join(root, INVENTORY_PATH), "utf8"),
  ) as Inventory;
  const pkg = appPackage(options.apk);
  const children: Array<NodeChildProcess.ChildProcess> = [];
  const logcatChunks: Array<Buffer> = [];
  // Whether logcat exited before the run ended, which would leave logcat.txt without the rest of the run.
  let logcatDied = false;
  let stopping = false;
  let failure: unknown;
  let rawLog = "";
  let serverPort = 0;
  try {
    const server = await startServer(children);
    serverPort = server.port;
    // Root, for iptables and tcpdump: the emulator's Google APIs images allow it.
    await becomeRoot();
    // After `adb root`, which restarts adbd and would end a logcat started before it.
    const logcat = NodeChildProcess.spawn("adb", ["logcat", "-v", "time"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    logcat.stdout.on("data", (chunk: Buffer) => logcatChunks.push(chunk));
    logcat.on("exit", () => {
      if (!stopping) logcatDied = true;
    });
    children.push(logcat);
    await startNetworkLog();
    adb(["install", options.apk], 300_000);
    log(`installed ${pkg}.`);
    await startFlowCapture(pkg, children);
    await useApp(pkg, server);
  } catch (error) {
    failure = error;
    try {
      await readScreen();
      saveScreen("failure");
    } catch {}
  } finally {
    try {
      await stopApp(pkg);
    } catch (error) {
      failure ??= error;
    }
    try {
      await stopFlowCapture();
    } catch (error) {
      failure ??= error;
    }
    try {
      rawLog = await collectNetworkLog();
    } catch (error) {
      failure ??= error;
    }
    stopping = true;
    for (const child of children) {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    }
  }
  NodeFS.writeFileSync(NodePath.join(options.artifactsDir, "network.jsonl"), rawLog);
  NodeFS.writeFileSync(NodePath.join(options.artifactsDir, "flows.txt"), flowOutput);
  NodeFS.writeFileSync(
    NodePath.join(options.artifactsDir, "server.log"),
    redact(withoutQrCode(serverOutput)),
  );
  NodeFS.writeFileSync(
    NodePath.join(options.artifactsDir, "logcat.txt"),
    redact(Buffer.concat(logcatChunks).toString()),
  );

  const problems: Array<string> = [];
  if (failure !== undefined)
    problems.push(
      `The run failed: ${failure instanceof Error ? failure.message : String(failure)}`,
    );
  const networkLog = parseNetworkLog(rawLog);
  const events = networkLog.events;
  const flows = parseFlows(flowOutput, pkg);
  const appEvents = [...events.filter((event) => event.package === pkg), ...flows];
  const otherEvents = events.filter(
    (event) => event.package !== pkg && !(event.package === HELPER && isCanary(event)),
  );
  if (networkLog.loggingEnabled !== true) problems.push("Android didn't turn the network log on.");
  if (networkLog.lostBatches > 0)
    problems.push(`Android no longer had ${networkLog.lostBatches} of the network log's batches.`);
  if (logcatDied)
    problems.push("logcat stopped before the run ended, so logcat.txt is incomplete.");
  const captureProblem = flowCaptureProblem();
  if (captureProblem !== undefined) problems.push(`The flows are incomplete: ${captureProblem}`);
  if (!events.some((event) => event.package === HELPER && isCanary(event)))
    problems.push(`The log lacks the helper's canary lookup of ${CANARY}, so it can't be trusted.`);
  // The app's own connection to the server it paired with proves the flows are its.
  if (
    failure === undefined &&
    !flows.some(
      (flow) => flow.type === "connect" && flow.address === HOST_ALIAS && flow.port === serverPort,
    )
  )
    problems.push(`tcpdump shows no flow from ${pkg} to the paired server.`);

  const app = compareWithInventory(inventory, appEvents);
  const others = compareWithInventory(inventory, otherEvents);
  for (const observed of app)
    if (observed.problem !== undefined)
      problems.push(
        `${observed.host} (${observed.kinds.join(", ")}) by ${pkg}: ${observed.problem}`,
      );

  const summary = [
    formatReport({ app, others, appPackage: pkg }),
    `${appEvents.length} events of the app's, ${events.length} in all, in ${networkLog.batches} batches.`,
    "",
    ...(problems.length > 0 ? ["### Problems", "", ...problems.map((p) => `- ${p}`), ""] : []),
  ].join("\n");
  NodeFS.writeFileSync(
    NodePath.join(options.artifactsDir, "report.json"),
    JSON.stringify({ package: pkg, app, others, problems }, null, 2),
  );
  if (process.env.GITHUB_STEP_SUMMARY)
    NodeFS.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  console.log(summary);
  for (const problem of problems) console.log(`::error::${problem}`);
  return problems.length > 0 ? 1 : 0;
}

const isCanary = (event: NetworkEvent) => event.type === "dns" && event.host === CANARY;

process.exitCode = await main();
process.exit();
