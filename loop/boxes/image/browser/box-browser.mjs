#!/usr/local/bin/node
// box-browser: a headless Chrome in a loop box, for the app an agent starts on the box's own
// loopback. One browser stays up between commands, so an agent can click through its app, read
// the page and its errors, and take pictures, wide and phone-narrow, light and dark. It reaches
// the box's loopback alone: no proxy, and every request to another host is refused and listed.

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
const SOCKET = NodePath.join(STATE, "sock");
const LOG = NodePath.join(STATE, "log");
const PICTURES = NodePath.join(HOME, "pictures");

const VIEWS = { wide: { width: 1440, height: 900 }, narrow: { width: 390, height: 844 } };
const THEMES = ["light", "dark"];
/** The most a picture may weigh, and how tall a whole-page one may be: what a run keeps. */
const MAX_PICTURE = 4 * 1024 * 1024;
const MAX_HEIGHT = 16384;
/** The relay's port on the box's loopback, the box's one way out: never the browser's. */
const RELAY_PORT = "3128";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const IDLE_MS = 30 * 60_000;
const TIMEOUT_MS = 30_000;
const START_MS = 60_000;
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

/** The host a refused request named, for the list `errors` gives. */
function hostOf(raw) {
  try {
    const url = new URL(raw);
    return url.host || url.protocol;
  } catch {
    return String(raw).slice(0, 80);
  }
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

// The browser's side: one process that holds the browser and answers commands on a socket.

async function serve() {
  NodeFS.mkdirSync(STATE, { recursive: true, mode: 0o700 });
  if (await answers(SOCKET)) return; // Another is serving already.
  NodeFS.rmSync(SOCKET, { force: true });

  const { chromium } = await import("playwright-core");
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
    args: [
      "--no-proxy-server",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]",
    ],
  });
  const context = await browser.newContext({
    viewport: VIEWS.wide,
    colorScheme: "light",
    serviceWorkers: "block",
  });
  const events = [];
  const refused = new Set();
  const note = (line) => {
    if (events.length < MAX_EVENTS) events.push(cut(line, MAX_LINE));
  };
  await context.route(
    () => true,
    (route) => {
      const url = route.request().url();
      if (reachable(url)) return route.continue();
      refused.add(hostOf(url));
      return route.abort("blockedbyclient");
    },
  );
  await context.routeWebSocket(
    (url) => !reachable(url.href),
    (ws) => {
      refused.add(hostOf(ws.url()));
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
    if (refused.size > 0)
      parts.push(`${refused.size} outside host${refused.size === 1 ? "" : "s"} refused`);
    return parts.length === 0 ? "" : `\n${parts.join(", ")}: box-browser errors lists them`;
  };
  const settle = () => page.waitForLoadState("load", { timeout: 5000 }).catch(() => {});
  const where = async () => `${page.url()}\ntitle: ${await page.title()}`;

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
      const lines = [...events];
      if (refused.size > 0) lines.push(`refused, outside the box: ${[...refused].join(", ")}`);
      return lines.length === 0 ? "no errors since the last open" : lines.join("\n");
    },
    async eval({ expression }) {
      const value = await page.evaluate(expression);
      return cut(JSON.stringify(value) ?? "undefined", MAX_TEXT);
    },
    async shot({ name, views, themes, full }) {
      NodeFS.mkdirSync(PICTURES, { recursive: true });
      const lines = [];
      let failed = false;
      try {
        for (const view of views) {
          await page.setViewportSize(VIEWS[view]);
          for (const theme of themes) {
            await page.emulateMedia({ colorScheme: theme });
            // Two frames, so the page has drawn itself in the new size and scheme.
            await page
              .evaluate(
                () =>
                  new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
              )
              .catch(() => {});
            const options = { animations: "disabled", caret: "hide", timeout: TIMEOUT_MS };
            let tall = false;
            if (full) {
              const height = await page.evaluate(() =>
                Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
              );
              options.fullPage = true;
              if (height > MAX_HEIGHT) {
                tall = true;
                options.clip = { x: 0, y: 0, width: VIEWS[view].width, height: MAX_HEIGHT };
              }
            }
            const png = await page.screenshot(options);
            const file = NodePath.join(PICTURES, `${name}-${view}-${theme}.png`);
            const size = pngSize(png);
            if (size === null) {
              failed = true;
              lines.push(`${view} ${theme}: Chrome's picture wasn't a PNG`);
            } else if (png.length > MAX_PICTURE) {
              failed = true;
              lines.push(
                `${view} ${theme}: ${(png.length / 1048576).toFixed(1)} MB, over the 4 MB a run keeps: take it without --full`,
              );
            } else {
              NodeFS.writeFileSync(file, png, { mode: 0o644 });
              const kb = Math.ceil(png.length / 1024);
              lines.push(
                `${file} (${size.width}x${size.height}, ${kb} KB)${tall ? `, cut at ${MAX_HEIGHT} px tall` : ""}`,
              );
            }
          }
        }
      } finally {
        await page.setViewportSize(VIEWS[state.view]).catch(() => {});
        await page.emulateMedia({ colorScheme: state.theme }).catch(() => {});
      }
      if (failed) throw new Error(lines.join("\n"));
      return lines.join("\n") + summary();
    },
    async status() {
      return `${versions()}\nopen: ${page.url()}${summary()}`;
    },
    async close() {
      setImmediate(stop);
      return "closed";
    },
  };

  let idle;
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(stop, IDLE_MS);
  };
  let queue = Promise.resolve();
  const server = NodeNet.createServer((conn) => {
    let input = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      input += chunk;
      if (input.length > MAX_REQUEST) conn.destroy();
      const end = input.indexOf("\n");
      if (end === -1) return;
      conn.removeAllListeners("data");
      touch();
      queue = queue.then(async () => {
        let reply;
        try {
          const request = JSON.parse(input.slice(0, end));
          const command = Object.hasOwn(commands, request.command)
            ? commands[request.command]
            : undefined;
          if (command === undefined) throw new Error(`no command ${request.command}`);
          reply = { ok: true, text: await command(request) };
        } catch (e) {
          reply = { ok: false, text: e instanceof Error ? e.message : String(e) };
        }
        conn.end(`${JSON.stringify(reply)}\n`);
      });
    });
    conn.on("error", () => {});
  });
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    server.close();
    NodeFS.rmSync(SOCKET, { force: true });
    await browser.close().catch(() => {});
    process.exit(0);
  }
  browser.on("disconnected", stop);
  process.on("SIGTERM", stop);
  server.on("error", (e) => {
    // Another started serving first: it serves, and this one goes.
    process.stderr.write(`box-browser: ${e.message}\n`);
    browser.close().finally(() => process.exit(e.code === "EADDRINUSE" ? 0 : 1));
  });
  server.listen(SOCKET, touch);
}

// The command's side: asks the browser's process, starting it first if it isn't up.

function answers(socket) {
  return new Promise((done) => {
    const conn = NodeNet.connect(socket);
    conn.on("connect", () => {
      conn.destroy();
      done(true);
    });
    conn.on("error", () => done(false));
  });
}

function ask(request) {
  return new Promise((done, fail) => {
    const conn = NodeNet.connect(SOCKET);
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
  NodeFS.mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const log = NodeFS.openSync(LOG, "a", 0o600);
  const child = NodeChildProcess.spawn(
    process.execPath,
    [NodeURL.fileURLToPath(import.meta.url), "serve"],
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
    if (await answers(SOCKET)) return;
    if (exited && !(await answers(SOCKET))) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  const tail = NodeFS.existsSync(LOG) ? NodeFS.readFileSync(LOG, "utf8").slice(-4000) : "";
  throw new Error(`the browser didn't start. Its log, ${LOG}, ends:\n${tail}`);
}

async function send(request) {
  if (request.command === "close" || request.command === "status") {
    if (!(await answers(SOCKET))) return { ok: true, text: "no browser is running" };
  } else if (!(await answers(SOCKET))) {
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
<script>
  fetch("http://1.1.1.1/selftest").catch(() => {});
  try { new WebSocket("ws://example.net/selftest"); } catch {}
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) =>
    console.error(e.matches ? "selftest: dark" : "selftest: light"));
</script>
</body></html>`;

async function selftest() {
  const server = NodeHttp.createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(SELFTEST_PAGE);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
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
    r = await send({ command: "errors" });
    check(r.ok && r.text.includes("selftest: clicked"), "lists the page's console errors", r.text);
    check(r.ok && r.text.includes("selftest: dark"), "shows the page in the dark scheme", r.text);
    for (const host of ["example.com", "1.1.1.1", "example.net"]) {
      check(
        r.ok &&
          new RegExp(`refused, outside the box: .*${host.replaceAll(".", "\\.")}`).test(r.text),
        `refuses the page's request to ${host}`,
        r.text,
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
  }
  process.stdout.write(failures === 0 ? "selftest passed\n" : `selftest failed: ${failures}\n`);
  return failures === 0;
}

async function main(argv) {
  if (argv[0] === "serve") return serve();
  if (argv[0] === "--version") {
    process.stdout.write(`${versions()}\n`);
    return;
  }
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (argv[0] === "selftest") {
    process.exitCode = (await selftest()) ? 0 : 1;
    return;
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
