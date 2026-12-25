#!/usr/local/bin/node
// box-browser: a headless Chrome in a loop box, kept up between commands, for the app an agent
// starts on the box's loopback: click through it, read it and its errors, and picture it. Every
// connection Chrome makes, from a page or a worker, goes through a SOCKS gate of its own that
// carries loopback alone and refuses, and lists, anything else.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const HERE = NodePath.dirname(NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url)));
const CHROME = NodePath.join(HERE, "chrome-headless-shell-linux64", "chrome-headless-shell");
const HOME = process.env.HOME || "/home/box";
const STATE = NodePath.join(HOME, ".box-browser");
const LOG = NodePath.join(STATE, "log");
// An abstract socket: no file, and the box's network namespace is its own, so it is this box's.
const ADDRESS = { path: `\0box-browser-${process.getuid()}` };
// Held by a command while the browser it asked for starts, so `close` and `status` wait for it.
const STARTING = { path: `\0box-browser-starting-${process.getuid()}` };
const PICTURES = NodePath.join(HOME, "pictures");

const VIEWS = { wide: { width: 1440, height: 900 }, narrow: { width: 390, height: 844 } };
const THEMES = ["light", "dark"];
/** The most a picture may weigh, and how tall a whole-page one may be: what a run keeps. */
const MAX_PICTURE = 4 * 1024 * 1024;
const MAX_HEIGHT = 16384;
const MAX_WIDTH = 4096;
/** The relay's port on the box's loopback, the box's one way out: never the browser's. */
const RELAY_PORT = "3128";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const IDLE_MS = 30 * 60_000;
const TIMEOUT_MS = 30_000;
/**
 * How long a command may take before its answer says so; a stuck page can't hold the rest. A
 * shot's four pictures may each take 2 + 5 + 30 s, its own limits.
 */
const COMMAND_MS = { eval: TIMEOUT_MS, wait: 75_000, shot: 180_000 };
const DEFAULT_COMMAND_MS = 120_000;
const START_MS = 60_000;
/** How long the self-test may take, all told; the image test's limit for it is longer. */
const SELFTEST_MS = 5 * 60_000;
const MAX_EVENTS = 500;
const MAX_LINE = 1000;
const MAX_TEXT = 40_000;
const MAX_REQUEST = 1024 * 1024;

const USAGE = `box-browser: a headless Chrome for the app you start on this box's loopback.

  box-browser open <url>             open http://127.0.0.1:<port>/... (or localhost, [::1])
  box-browser click <selector>       click an element
  box-browser fill <selector> <text> type into a field, replacing what it holds
  box-browser press <key>            press a key, such as Enter or Tab
  box-browser wait <selector|ms>     wait for an element, or a number of milliseconds
  box-browser read [selector]        the page (or an element) as text: roles, names, values
  box-browser errors                 console errors, uncaught errors, failed requests, and
                                     outside hosts refused, since the last open
  box-browser eval <expression>      a JavaScript expression's value, in the page
  box-browser shot <name> [--view wide|narrow] [--theme light|dark] [--full]
                                     pictures in ~/pictures, wide (1440x900) and narrow
                                     (390x844), light and dark, all four unless narrowed
  box-browser status | close | selftest | --version

A selector is Playwright's: CSS, text=Save, or role=button[name="Save"].
`;

/** Whether the browser may load `raw`: the box's own loopback, but never the relay. */
function reachable(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "data:" || url.protocol === "blob:" || url.protocol === "about:") {
    return true;
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return false;
  if (!LOOPBACK.has(url.hostname)) return false;
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  return (url.port || (secure ? "443" : "80")) !== RELAY_PORT;
}

/**
 * The host and port a refused request named, for the list `errors` gives: spelled as the gate
 * spells the hosts it refuses, so a host refused both ways is listed once.
 */
function hostOf(raw) {
  try {
    const url = new URL(raw);
    if (!url.hostname) return url.protocol;
    const secure = url.protocol === "https:" || url.protocol === "wss:";
    return `${url.hostname}:${url.port || (secure ? "443" : "80")}`;
  } catch {
    return String(raw).slice(0, 80);
  }
}

/** `work`, or a failure saying `why` once `ms` have passed. */
function within(work, ms, why = `no answer in ${ms} ms`) {
  let timer;
  const late = new Promise((_, fail) => {
    timer = setTimeout(() => fail(new Error(why)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const cut = (text, max) => (text.length > max ? `${text.slice(0, max)}… (cut)` : text);

/** A PNG's width and height, from its header; null for anything else. */
function pngSize(buffer) {
  const signature = "89504e470d0a1a0a";
  if (buffer.length < 24 || buffer.subarray(0, 8).toString("hex") !== signature) return null;
  if (buffer.subarray(12, 16).toString("latin1") !== "IHDR") return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function versions() {
  const pkg = JSON.parse(
    NodeFS.readFileSync(
      NodePath.join(HERE, "node_modules", "playwright-core", "package.json"),
      "utf8",
    ),
  );
  const browsers = JSON.parse(
    NodeFS.readFileSync(
      NodePath.join(HERE, "node_modules", "playwright-core", "browsers.json"),
      "utf8",
    ),
  );
  const shell = browsers.browsers.find((b) => b.name === "chromium-headless-shell");
  return `box-browser: Playwright ${pkg.version}, Chrome headless shell ${shell.browserVersion}`;
}

/** The host a SOCKS request names, as `reachable` reads a URL's: an IPv6 address in brackets. */
function socksHost(type, bytes) {
  if (type === 1) return [...bytes].join(".");
  // Chrome names an IPv6 address as a name, unbracketed.
  let host = bytes.toString("latin1").toLowerCase();
  if (type === 4) {
    const groups = [];
    for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
    host = groups.join(":");
  }
  return NodeNet.isIPv6(host) ? new URL(`http://[${host}]/`).hostname : host;
}

/**
 * A SOCKS5 gate on the box's loopback that Chrome sends every connection through: one to the
 * box's loopback, but for the relay's port and the gate's own, is carried; any other is refused
 * and handed to `refuse`. Answers the gate's port.
 */
function socksGate(refuse) {
  let own = 0;
  const server = NodeNet.createServer((client) => {
    client.on("error", () => {});
    client.setTimeout(TIMEOUT_MS, () => client.destroy());
    const answer = (code) => client.end(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]));
    let input = Buffer.alloc(0);
    let greeted = false;
    const onData = (chunk) => {
      input = Buffer.concat([input, chunk]);
      if (input.length > 600 || input[0] !== 5) return client.destroy();
      if (!greeted) {
        if (input.length < 2 || input.length < 2 + input[1]) return;
        const methods = input.subarray(2, 2 + input[1]);
        input = input.subarray(2 + input[1]);
        if (!methods.includes(0)) return client.end(Buffer.from([5, 0xff]));
        greeted = true;
        client.write(Buffer.from([5, 0]));
        if (input.length === 0) return;
        if (input[0] !== 5) return client.destroy();
      }
      if (input.length < 5) return;
      const type = input[3];
      const start = type === 3 ? 5 : 4;
      const length = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? input[4] : -1;
      if (length < 0) return answer(8);
      if (input.length < start + length + 2) return;
      client.removeListener("data", onData);
      client.pause();
      client.setTimeout(0);
      if (input[1] !== 1) return answer(7);
      const host = socksHost(type, input.subarray(start, start + length));
      const port = input.readUInt16BE(start + length);
      const early = input.subarray(start + length + 2);
      if (!LOOPBACK.has(host) || String(port) === RELAY_PORT || port === own) {
        refuse(`${host}:${port}`);
        return answer(2);
      }
      // As Chrome does, `localhost` is either loopback address, whichever the app listens on.
      const addresses =
        host === "localhost" ? ["127.0.0.1", "::1"] : [host.replace(/^\[|\]$/g, "")];
      let upstream;
      client.on("close", () => upstream?.destroy());
      const dial = (i) => {
        upstream = NodeNet.connect({ host: addresses[i], port });
        let connected = false;
        upstream.on("connect", () => {
          connected = true;
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (early.length > 0) upstream.write(early);
          client.pipe(upstream);
          upstream.pipe(client);
          client.resume();
          upstream.on("close", () => client.destroy());
        });
        upstream.on("error", () => {
          if (connected) client.destroy();
          else if (i + 1 < addresses.length) dial(i + 1);
          else answer(5);
        });
      };
      dial(0);
    };
    client.on("data", onData);
  });
  return new Promise((done, fail) => {
    server.on("error", fail);
    server.listen(0, "127.0.0.1", () => {
      own = server.address().port;
      done(own);
    });
  });
}

// The browser's side: one process that holds the browser and answers commands on a socket.

async function serve(starter) {
  NodeFS.mkdirSync(STATE, { recursive: true, mode: 0o700 });
  let idle;
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(stop, IDLE_MS);
  };
  // Chrome, once it has started: commands that come before wait for it.
  let ready;
  let queue = Promise.resolve();
  // A command past its time is answered so and marked, and the browser closes: what the command
  // still does can't change the page under the next one, nor be taken for its answer.
  const limited = (request, work) => {
    const ms = COMMAND_MS[request.command] ?? DEFAULT_COMMAND_MS;
    let timer;
    const late = new Promise((_, fail) => {
      timer = setTimeout(() => {
        request.over = true;
        fail(
          new Error(
            `${request.command} didn't finish in ${ms / 1000} s: the page may be stuck, so the browser has closed. Open the page again`,
          ),
        );
      }, ms);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  };
  const server = NodeNet.createServer((conn) => {
    let input = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      input += chunk;
      if (input.length > MAX_REQUEST) return conn.destroy();
      const end = input.indexOf("\n");
      if (end === -1) return;
      conn.removeAllListeners("data");
      touch();
      let request;
      try {
        request = JSON.parse(input.slice(0, end));
      } catch {}
      if (typeof request !== "object" || request === null) request = {};
      const run = async () => {
        if (request.command === "close") {
          // At once, even while Chrome starts.
          conn.end(`${JSON.stringify({ ok: true, text: "closed" })}\n`);
          return stop();
        }
        let reply;
        let up;
        try {
          up = await ready;
          const command = Object.hasOwn(up.commands, request.command)
            ? up.commands[request.command]
            : undefined;
          if (command === undefined) throw new Error(`no command ${request.command}`);
          reply = { ok: true, text: await limited(request, command(request)) };
        } catch (e) {
          reply = { ok: false, text: e instanceof Error ? e.message : String(e) };
          // Playwright's own limit came first: a page that no longer answers is stuck, and the
          // browser closes as it would past the command's limit.
          if (up && !request.over && e?.name === "TimeoutError" && !(await up.responsive())) {
            request.over = true;
            reply.text +=
              "\nThe page stopped answering, so the browser has closed. Open the page again";
          }
        }
        touch();
        // However much a page puts in a title, a URL or an error.
        reply.text = cut(reply.text, MAX_TEXT + 4 * MAX_LINE);
        conn.end(`${JSON.stringify(reply)}\n`);
        if (request.over) stop();
      };
      // Status and close answer at once, even while a command is stuck.
      if (request.command === "status" || request.command === "close") run();
      else queue = queue.then(run);
    });
    conn.on("error", () => {});
  });
  let stopping = false;
  async function stop(code = 0) {
    if (stopping) return;
    stopping = true;
    // Once every command waiting has its answer, or after a while if one won't take it.
    const closed = new Promise((done) => server.close(done));
    // A browser still starting, or one that won't close, isn't waited for long: it goes with this
    // process.
    await within(
      (ready ?? Promise.reject(new Error("not started"))).then(({ browser }) => browser.close()),
      5000,
    ).catch(() => {});
    await within(closed, 2000).catch(() => {});
    process.exit(code);
  }
  // Binding the socket is the claim to serve: the kernel lets one process have it at a time, and
  // frees it when that process ends however it ends, so there is no lock to take or leave stale.
  try {
    await new Promise((done, fail) => {
      server.once("error", fail);
      server.listen(ADDRESS, done);
    });
  } catch (e) {
    if (e.code === "EADDRINUSE") return; // Another serves, or is starting to.
    throw e;
  }
  // The command that started this is waiting for it, or a close or status that saw it go may
  // have said none is running: then this mustn't start a browser.
  if (process.ppid !== starter) {
    server.close();
    return;
  }
  server.on("error", (e) => {
    process.stderr.write(`box-browser: ${e.message}\n`);
    stop(1);
  });
  process.on("SIGTERM", () => stop());
  touch();
  // Chrome's start has its own limit; this one bounds the setting up after it too.
  ready = within(launch(), 2 * START_MS, `no browser in ${(2 * START_MS) / 1000} s`).catch((e) => {
    throw new Error(`the browser didn't start: ${e instanceof Error ? e.message : String(e)}`);
  });
  try {
    (await ready).browser.on("disconnected", () => stop());
  } catch (e) {
    // The commands waiting get this as their answer, and the process goes with them.
    process.stderr.write(`box-browser: ${e.message}\n`);
    await stop(1);
  }
}

/** Starts Chrome behind the gate, and answers it with the commands that drive it. */
async function launch() {
  const { chromium } = await import("playwright-core");
  // The outside hosts refused since the last open, as many as `errors` lists, and a count of
  // the requests refused past them.
  const refused = new Set();
  let unlisted = 0;
  const refuse = (host) => {
    const name = cut(host, 255);
    if (refused.has(name)) return;
    if (refused.size < MAX_EVENTS) refused.add(name);
    else unlisted++;
  };
  const gate = await socksGate(refuse);
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(https?|all|no)_proxy$/i.test(name)) delete env[name];
  }
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    // Chrome's own sandbox needs new user namespaces or a setuid helper, neither of which a box
    // allows: the box is the wall, as it is for everything else the agent runs.
    chromiumSandbox: false,
    env,
    timeout: START_MS,
    args: [
      // Every connection, loopback's too, from pages and workers alike, through the gate.
      `--proxy-server=socks5://127.0.0.1:${gate}`,
      "--proxy-bypass-list=<-loopback>",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE ::1",
      "--disable-dev-shm-usage",
      "--disable-gpu",
    ],
  });
  const context = await browser.newContext({
    viewport: VIEWS.wide,
    colorScheme: "light",
    serviceWorkers: "block",
  });
  const events = [];
  const note = (line) => {
    if (events.length < MAX_EVENTS) events.push(cut(line, MAX_LINE));
  };
  await context.route(
    () => true,
    (route) => {
      const url = route.request().url();
      if (reachable(url)) return route.continue();
      refuse(hostOf(url));
      return route.abort("blockedbyclient");
    },
  );
  await context.routeWebSocket(
    (url) => !reachable(url.href),
    (ws) => {
      refuse(hostOf(ws.url()));
      return ws.close({ code: 1008, reason: "box-browser: outside the box" });
    },
  );
  const page = await context.newPage();
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") note(`console ${m.type()}: ${m.text()}`);
  });
  page.on("pageerror", (e) => note(`uncaught: ${e.message}`));
  page.on("requestfailed", (r) => {
    if (reachable(r.url())) note(`failed: ${r.method()} ${r.url()}: ${r.failure()?.errorText}`);
  });
  page.on("response", (r) => {
    if (r.status() >= 400) note(`HTTP ${r.status()}: ${r.request().method()} ${r.url()}`);
  });
  page.on("crash", () => note("the page crashed"));
  page.on("dialog", (d) => {
    note(`dialog (${d.type()}), dismissed: ${d.message()}`);
    d.dismiss().catch(() => {});
  });
  context.on("page", (other) => {
    if (other !== page) note(`a new tab opened, not followed: ${other.url()}`);
  });

  const state = { view: "wide", theme: "light" };
  const summary = () => {
    const parts = [];
    if (events.length > 0) parts.push(`${events.length} problem${events.length === 1 ? "" : "s"}`);
    const hosts = `${refused.size}${unlisted > 0 ? " or more" : ""}`;
    if (refused.size > 0) parts.push(`${hosts} outside host${hosts === "1" ? "" : "s"} refused`);
    return parts.length === 0 ? "" : `\n${parts.join(", ")}: box-browser errors lists them`;
  };
  const settle = () => page.waitForLoadState("load", { timeout: 5000 }).catch(() => {});
  const where = async () =>
    `${cut(page.url(), MAX_LINE)}\ntitle: ${cut(await page.title(), MAX_LINE)}`;

  const commands = {
    async open({ url }) {
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(`not a URL: ${url}`);
      }
      if (!["http:", "https:"].includes(parsed.protocol) || !reachable(url)) {
        throw new Error(
          `${url} isn't on this box's loopback: open http://127.0.0.1:<port>/, localhost or [::1], never the relay's port ${RELAY_PORT}`,
        );
      }
      events.length = 0;
      refused.clear();
      unlisted = 0;
      const answer = await page.goto(url, { waitUntil: "load", timeout: TIMEOUT_MS });
      return `${answer ? `HTTP ${answer.status()}` : "opened"} ${await where()}${summary()}`;
    },
    async click({ target }) {
      await page.locator(target).click({ timeout: TIMEOUT_MS });
      await settle();
      return `clicked ${target}\n${await where()}${summary()}`;
    },
    async fill({ target, text }) {
      await page.locator(target).fill(text, { timeout: TIMEOUT_MS });
      return `filled ${target}${summary()}`;
    },
    async press({ key }) {
      await page.keyboard.press(key);
      await settle();
      return `pressed ${key}\n${await where()}${summary()}`;
    },
    async wait({ target }) {
      if (/^\d+$/.test(target)) {
        await page.waitForTimeout(Math.min(Number(target), 60_000));
        return `waited ${Math.min(Number(target), 60_000)} ms${summary()}`;
      }
      await page.locator(target).first().waitFor({ timeout: 60_000 });
      return `${target} is there${summary()}`;
    },
    async read({ target }) {
      const text = await page.locator(target || "body").ariaSnapshot({ timeout: TIMEOUT_MS });
      return `${await where()}\n${cut(text, MAX_TEXT)}${summary()}`;
    },
    async errors() {
      const lines = [];
      if (refused.size > 0) {
        const more = unlisted > 0 ? `, and ${unlisted} more requests to hosts not listed` : "";
        lines.push(`refused, outside the box: ${[...refused].join(", ")}${more}`);
      }
      lines.push(...events);
      return lines.length === 0 ? "no errors since the last open" : cut(lines.join("\n"), MAX_TEXT);
    },
    async eval({ expression }) {
      const value = await page.evaluate(expression);
      return cut(JSON.stringify(value) ?? "undefined", MAX_TEXT);
    },
    async shot(request) {
      const { name, views, themes, full } = request;
      NodeFS.mkdirSync(PICTURES, { recursive: true });
      const file = (view, theme) => NodePath.join(PICTURES, `${name}-${view}-${theme}.png`);
      // A shot keeps all its pictures or none: an older picture by a name it takes, or part of
      // its own set, would read as its answer.
      for (const view of views) {
        for (const theme of themes) NodeFS.rmSync(file(view, theme), { force: true });
      }
      const lines = [];
      const taken = [];
      let failed = false;
      try {
        for (const view of views) {
          await page.setViewportSize(VIEWS[view]);
          for (const theme of themes) {
            await page.emulateMedia({ colorScheme: theme });
            // Two frames, so the page has drawn itself in the new size and scheme; a page that
            // never draws a frame gets two seconds.
            await within(
              page.evaluate(
                () =>
                  new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
              ),
              2000,
            ).catch(() => {});
            const options = { animations: "disabled", caret: "hide", timeout: TIMEOUT_MS };
            let clipped = false;
            if (full) {
              // The whole page, but never past what a run keeps, however wide or tall it says
              // it is: Chrome draws only the clip.
              const extent = await within(
                page.evaluate(() => [
                  Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0),
                  Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
                ]),
                5000,
              ).catch(() => null);
              if (extent === null) throw new Error("the page didn't say how big it is");
              const [width, height] = extent.map((n) => (Number.isFinite(n) ? n : Infinity));
              clipped = width > MAX_WIDTH || height > MAX_HEIGHT;
              options.fullPage = true;
              options.clip = {
                x: 0,
                y: 0,
                width: Math.max(1, Math.min(width, MAX_WIDTH)),
                height: Math.max(1, Math.min(height, MAX_HEIGHT)),
              };
            }
            const png = await page.screenshot(options);
            const size = pngSize(png);
            if (size === null || png.length > MAX_PICTURE) failed = true;
            if (size === null) {
              lines.push(`${view} ${theme}: Chrome's picture wasn't a PNG`);
            } else if (png.length > MAX_PICTURE) {
              lines.push(
                `${view} ${theme}: ${(png.length / 1048576).toFixed(1)} MB, over the 4 MB a run keeps: take it without --full`,
              );
            } else {
              taken.push([file(view, theme), png]);
              const kb = Math.ceil(png.length / 1024);
              lines.push(
                `${file(view, theme)} (${size.width}x${size.height}, ${kb} KB)${clipped ? `, cut at ${MAX_WIDTH}x${MAX_HEIGHT} px` : ""}`,
              );
            }
          }
        }
      } finally {
        await page.setViewportSize(VIEWS[state.view]).catch(() => {});
        await page.emulateMedia({ colorScheme: state.theme }).catch(() => {});
      }
      if (failed) throw new Error(`${lines.join("\n")}\nno pictures kept`);
      if (request.over) return "";
      try {
        for (const [path, png] of taken) NodeFS.writeFileSync(path, png, { mode: 0o644 });
      } catch (e) {
        for (const [path] of taken) NodeFS.rmSync(path, { force: true });
        throw new Error(`no pictures kept: ${e.message}`, { cause: e });
      }
      return lines.join("\n") + summary();
    },
    async status() {
      return `${versions()}\nopen: ${cut(page.url(), MAX_LINE)}${summary()}`;
    },
  };

  /** Whether the page's own thread still answers. */
  const responsive = () =>
    within(page.evaluate("1"), 2000).then(
      () => true,
      () => false,
    );
  return { browser, commands, responsive };
}

// The command's side: asks the browser's process, starting it first if it isn't up.

function answers(address = ADDRESS) {
  return new Promise((done) => {
    const conn = NodeNet.connect(address);
    conn.on("connect", () => {
      conn.destroy();
      done(true);
    });
    conn.on("error", () => done(false));
  });
}

function ask(request) {
  return new Promise((done, fail) => {
    const conn = NodeNet.connect(ADDRESS);
    let output = "";
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.write(`${JSON.stringify(request)}\n`));
    conn.on("data", (chunk) => {
      output += chunk;
    });
    conn.on("end", () => {
      try {
        done(JSON.parse(output));
      } catch {
        fail(new Error("the browser's process stopped without an answer"));
      }
    });
    conn.on("error", fail);
  });
}

async function start() {
  // Another command may hold it already, starting a browser too: either is the one starting.
  const starting = NodeNet.createServer((conn) => conn.destroy());
  await new Promise((done) => {
    starting.once("error", done);
    starting.listen(STARTING, done);
  });
  try {
    await spawnServer();
  } finally {
    starting.close();
  }
}

async function spawnServer() {
  NodeFS.mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const log = NodeFS.openSync(LOG, "a", 0o600);
  const child = NodeChildProcess.spawn(
    process.execPath,
    [NodeURL.fileURLToPath(import.meta.url), "serve", String(process.pid)],
    {
      detached: true,
      stdio: ["ignore", log, log],
    },
  );
  NodeFS.closeSync(log);
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  child.unref();
  const by = Date.now() + START_MS;
  while (Date.now() < by) {
    // Ours goes when it fails, or when another bound the socket first, which then answers.
    const gone = exited;
    if (await answers()) return;
    if (gone) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  // Ours mustn't start a browser after this says none started: unbound, it just ends; bound,
  // it closes the browser it may be starting.
  if (!exited) child.kill("SIGTERM");
  const tail = NodeFS.existsSync(LOG) ? NodeFS.readFileSync(LOG, "utf8").slice(-4000) : "";
  throw new Error(`the browser didn't start. Its log, ${LOG}, ends:\n${tail}`);
}

async function send(request) {
  if (JSON.stringify(request).length >= MAX_REQUEST) {
    return { ok: false, text: `the command is too long: at most ${MAX_REQUEST / 1024} KB` };
  }
  if (request.command === "close" || request.command === "status") {
    // A browser another command is starting is running, as far as these go: wait for it. Its
    // starter lets STARTING go only once it answers, so STARTING is asked first.
    const by = Date.now() + START_MS;
    for (;;) {
      const starting = await answers(STARTING);
      if (await answers()) break;
      if (!starting || Date.now() > by) return { ok: true, text: "no browser is running" };
      await new Promise((done) => setTimeout(done, 100));
    }
  } else if (!(await answers())) {
    await start();
  }
  return ask(request);
}

function parse(argv) {
  const [command, ...rest] = argv;
  const need = (n, what) => {
    if (rest.length < n) throw new Error(`box-browser ${command} needs ${what}`);
  };
  switch (command) {
    case "open":
      need(1, "a URL");
      return { command, url: rest[0] };
    case "click":
      need(1, "a selector");
      return { command, target: rest.join(" ") };
    case "fill":
      need(2, "a selector and the text");
      return { command, target: rest[0], text: rest.slice(1).join(" ") };
    case "press":
      need(1, "a key");
      return { command, key: rest[0] };
    case "wait":
      need(1, "a selector or a number of milliseconds");
      return { command, target: rest.join(" ") };
    case "read":
      return { command, target: rest.join(" ") };
    case "eval":
      need(1, "an expression");
      return { command, expression: rest.join(" ") };
    case "errors":
    case "status":
    case "close":
      return { command };
    case "shot": {
      const request = {
        command,
        name: "",
        views: Object.keys(VIEWS),
        themes: THEMES,
        full: false,
      };
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === "--full") request.full = true;
        else if (arg === "--view" && Object.hasOwn(VIEWS, rest[i + 1])) request.views = [rest[++i]];
        else if (arg === "--theme" && THEMES.includes(rest[i + 1])) request.themes = [rest[++i]];
        else if (!arg.startsWith("-") && request.name === "") request.name = arg;
        else throw new Error(`box-browser shot: what is ${arg}?`);
      }
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(request.name)) {
        throw new Error(
          "box-browser shot needs a name: lowercase letters, digits and -, 40 at most",
        );
      }
      return request;
    }
    default:
      throw new Error(`no command ${command ?? ""}`);
  }
}

// The self-test: a page served on the box's loopback, driven, pictured, and kept in the box.

const SELFTEST_PAGE = `<!doctype html>
<html><head><title>box-browser selftest</title>
<style>body{background:#fff;color:#000} @media (prefers-color-scheme: dark){body{background:#000;color:#fff}}</style>
</head><body>
<h1>Waiting</h1>
<button onclick="document.querySelector('h1').textContent='Changed'; console.error('selftest: clicked')">Change</button>
<img src="https://example.com/selftest.png" alt="">
<img src="/to-relay" alt="">
<script>
  fetch("http://1.1.1.1/selftest").catch(() => {});
  try { new WebSocket("ws://example.net/selftest"); } catch {}
  // Ways past a page's request filters, each at the relay's port: a redirect (the image above),
  // a shared worker, a worker's WebSocket, and a WebSocketStream.
  try { new SharedWorker("/worker.js"); } catch {}
  try { new Worker("/worker.js"); } catch {}
  try { if (globalThis.WebSocketStream) new WebSocketStream("ws://127.0.0.1:${RELAY_PORT}/stream"); } catch {}
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) =>
    console.error(e.matches ? "selftest: dark" : "selftest: light"));
</script>
</body></html>`;

const SELFTEST_WORKER = `
fetch("http://127.0.0.1:${RELAY_PORT}/worker").catch(() => {});
fetch("https://example.org/worker").catch(() => {});
try { new WebSocket("ws://127.0.0.1:${RELAY_PORT}/worker"); } catch {}
`;

/**
 * Listens on the relay's port when it's free (outside a box), counting what reaches it; in a box
 * the relay holds it, and the image test's stand-in proxy counts instead.
 */
function relayTrap() {
  const reached = { count: 0, listening: false };
  const trap = NodeNet.createServer((conn) => {
    reached.count++;
    conn.destroy();
  });
  trap.on("error", () => {});
  return new Promise((done) => {
    trap.listen(Number(RELAY_PORT), "127.0.0.1", () => {
      reached.listening = true;
      done({ reached, trap });
    });
    trap.on("error", () => done({ reached, trap: null }));
  });
}

async function selftest() {
  const server = NodeHttp.createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(SELFTEST_PAGE);
    } else if (req.url === "/to-relay") {
      res.writeHead(302, { location: `http://127.0.0.1:${RELAY_PORT}/redirected` });
      res.end();
    } else if (req.url === "/worker.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(SELFTEST_WORKER);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { reached, trap } = await relayTrap();
  const url = `http://127.0.0.1:${server.address().port}/`;
  let failures = 0;
  const check = (ok, what, said) => {
    if (!ok) failures++;
    process.stdout.write(`${ok ? "ok" : "not ok"} - ${what}${ok ? "" : `\n${said}`}\n`);
  };
  try {
    let r = await send({ command: "open", url });
    check(r.ok && r.text.startsWith("HTTP 200"), "opens a page on the box's loopback", r.text);
    r = await send({ command: "click", target: 'role=button[name="Change"]' });
    check(r.ok, "clicks a button", r.text);
    r = await send({ command: "read", target: "" });
    check(r.ok && r.text.includes("Changed"), "reads the page", r.text);
    r = await send({
      command: "shot",
      name: "selftest",
      views: ["wide", "narrow"],
      themes: THEMES,
      full: false,
    });
    check(r.ok, "takes four pictures", r.text);
    for (const [view, theme] of [
      ["wide", "light"],
      ["wide", "dark"],
      ["narrow", "light"],
      ["narrow", "dark"],
    ]) {
      const file = NodePath.join(PICTURES, `selftest-${view}-${theme}.png`);
      const size = NodeFS.existsSync(file) ? pngSize(NodeFS.readFileSync(file)) : null;
      check(
        size !== null && size.width === VIEWS[view].width && size.height === VIEWS[view].height,
        `the ${view} ${theme} picture is a ${VIEWS[view].width}x${VIEWS[view].height} PNG`,
        JSON.stringify(size),
      );
    }
    await send({ command: "wait", target: "1000" });
    r = await send({ command: "errors" });
    check(r.ok && r.text.includes("selftest: clicked"), "lists the page's console errors", r.text);
    check(r.ok && r.text.includes("selftest: dark"), "shows the page in the dark scheme", r.text);
    for (const host of ["example.com", "1.1.1.1", "example.net", "example.org"]) {
      check(
        r.ok &&
          new RegExp(`refused, outside the box: .*${host.replaceAll(".", "\\.")}`).test(r.text),
        `refuses the page's and its workers' requests to ${host}`,
        r.text,
      );
    }
    check(
      r.ok && r.text.includes(`127.0.0.1:${RELAY_PORT}`),
      `refuses a redirect's, the workers' and WebSocketStream's connections to the relay's port`,
      r.text,
    );
    if (reached.listening) {
      check(
        reached.count === 0,
        "nothing reached the relay's port",
        `${reached.count} connections`,
      );
    }
    for (const outside of [
      "https://example.com/",
      `http://127.0.0.1:${RELAY_PORT}/`,
      "file:///etc/passwd",
    ]) {
      r = await send({ command: "open", url: outside });
      check(
        !r.ok && r.text.includes("isn't on this box's loopback"),
        `won't open ${outside}`,
        r.text,
      );
    }
  } finally {
    await send({ command: "close" }).catch(() => {});
    server.close();
    trap?.close();
  }
  process.stdout.write(failures === 0 ? "selftest passed\n" : `selftest failed: ${failures}\n`);
  return failures === 0;
}

async function main(argv) {
  if (argv[0] === "serve") return serve(Number(argv[1]));
  if (argv[0] === "--version") {
    process.stdout.write(`${versions()}\n`);
    return;
  }
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (argv[0] === "selftest") {
    let passed = false;
    try {
      passed = await within(selftest(), SELFTEST_MS, `didn't finish in ${SELFTEST_MS / 1000} s`);
    } catch (e) {
      process.stdout.write(`not ok - the self-test ${e.message}\nselftest failed\n`);
      await within(send({ command: "close" }), 10_000).catch(() => {});
    }
    // Its page server may still be waiting on a stuck browser.
    process.exit(passed ? 0 : 1);
  }
  let request;
  try {
    request = parse(argv);
  } catch (e) {
    process.stderr.write(`${e.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  const reply = await send(request);
  (reply.ok ? process.stdout : process.stderr).write(`${reply.text}\n`);
  process.exitCode = reply.ok ? 0 : 1;
}

main(process.argv.slice(2)).catch((e) => {
  process.stderr.write(`box-browser: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
