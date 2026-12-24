import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { fillLogin, loginOrigin, loginValues, readLoginSite } from "./LoginFill.ts";

// Made-up values only; these pages are served from memory and never reach a network.
const USERNAME = "fixture-user@example.test";
const PASSWORD = `pa"ss\\wörd</script>😀`;
const CODE = "424242";

const SITE = "https://login.example.test";
const OTHER = "https://idp.other.test";

const page = (body: string) =>
  `<!doctype html><html><body>${body}<script>
    window.events = [];
    document.addEventListener("input", (event) => events.push("input:" + event.target.name), true);
    document.addEventListener("change", (event) => events.push("change:" + event.target.name), true);
    document.addEventListener("submit", (event) => { events.push("submit"); event.preventDefault(); }, true);
  </script></body></html>`;

describe("sign-in fill", () => {
  let browser: Browser;
  let context: BrowserContext;
  let tab: Page;
  let cdp: CDPSession;
  const pages = new Map<string, string>();

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    pages.clear();
    context = await browser.newContext();
    await context.route("**/*", (route) => {
      const body = pages.get(route.request().url());
      return body === undefined
        ? route.fulfill({ status: 404, body: "" })
        : route.fulfill({ status: 200, contentType: "text/html", body });
    });
    tab = await context.newPage();
    cdp = await context.newCDPSession(tab);
  });
  afterEach(async () => {
    await context.close();
  });

  const open = async (url: string, body: string) => {
    pages.set(url, page(body));
    await tab.goto(url);
  };
  const value = (selector: string) => tab.locator(selector).inputValue();
  const events = () => tab.evaluate("window.events") as Promise<Array<string>>;

  it("fills a one-page login's username and password without submitting it", async () => {
    await open(
      `${SITE}/login`,
      `<form><input name="email" type="email" autocomplete="username">
        <input name="password" type="password" autocomplete="current-password">
        <button>Sign in</button></form>`,
    );
    expect(await readLoginSite(cdp)).toBe(SITE);
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["username", "password"],
    });
    expect(await value("[name=email]")).toBe(USERNAME);
    expect(await value("[name=password]")).toBe(PASSWORD);
    expect(await events()).toEqual([
      "input:email",
      "change:email",
      "input:password",
      "change:password",
    ]);
    expect(tab.url(), "the form was not submitted").toBe(`${SITE}/login`);
  });

  it("fills a login that asks for the username, then the password on its next page", async () => {
    // Like many identity providers, the first page keeps a hidden password field for managers.
    await open(
      `${SITE}/identifier`,
      `<form><input name="identifier" type="text" autocomplete="username">
        <input name="hidden" type="password" tabindex="-1" aria-hidden="true"
          style="position:absolute;width:1px;height:1px;opacity:0"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["username"],
    });
    expect(await value("[name=identifier]")).toBe(USERNAME);
    expect(await value("[name=hidden]")).toBe("");

    await open(
      `${SITE}/challenge`,
      `<form><input name="shown" type="email" value="${USERNAME}" readonly>
        <input name="secret" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
    });
    expect(await value("[name=secret]")).toBe(PASSWORD);
  });

  it("types nothing and says so when the page has no field for the values", async () => {
    await open(`${SITE}/search`, `<input name="q" type="search"><input name="note" type="text">`);
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "noField",
    });
    expect(await value("[name=note]")).toBe("");
    expect(await events()).toEqual([]);
  });

  it("puts a password only into a password field and a code never into one", async () => {
    await open(`${SITE}/only-text`, `<form><input name="login" type="text"></form>`);
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({ outcome: "noField" });
    expect(await value("[name=login]")).toBe("");

    await open(`${SITE}/only-password`, `<form><input name="pin" type="password"></form>`);
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({ outcome: "noField" });
    expect(await value("[name=pin]")).toBe("");
  });

  it("leaves a sign-up form's new password alone", async () => {
    await open(
      `${SITE}/join`,
      `<form><input name="email" type="email"><input name="new" type="password" autocomplete="new-password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({ outcome: "noField" });
    expect(await value("[name=new]")).toBe("");
  });

  it("fills a one-time code, one character per box where the page splits it", async () => {
    await open(
      `${SITE}/otp`,
      `<input name="otp" inputmode="numeric" autocomplete="one-time-code">`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: ["oneTimeCode"],
    });
    expect(await value("[name=otp]")).toBe(CODE);

    await open(
      `${SITE}/boxes`,
      [...CODE]
        .map((_, index) => `<input name="d${index}" maxlength="1" aria-label="verification digit">`)
        .join(""),
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: ["oneTimeCode"],
    });
    const boxes = await Promise.all([...CODE].map((_, index) => value(`[name=d${index}]`)));
    expect(boxes.join("")).toBe(CODE);
  });

  it("types nothing once the page has moved to another site", async () => {
    await open(`${SITE}/login`, `<input name="password" type="password">`);
    const pinned = await readLoginSite(cdp);
    await open(`${OTHER}/login`, `<input name="password" type="password">`);
    expect(await fillLogin(cdp, pinned!, { password: PASSWORD })).toEqual({
      outcome: "siteChanged",
      origin: OTHER,
    });
    expect(await value("[name=password]")).toBe("");
  });

  it("types into a same-site frame but nothing into a frame from another site", async () => {
    pages.set(`${SITE}/frame`, page(`<input name="password" type="password">`));
    await open(
      `${SITE}/framed`,
      `<iframe src="${SITE}/frame" style="width:400px;height:200px"></iframe>`,
    );
    await tab.frame({ url: `${SITE}/frame` })!.waitForLoadState();
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
    });
    expect(
      await tab
        .frame({ url: `${SITE}/frame` })!
        .locator("input")
        .inputValue(),
    ).toBe(PASSWORD);

    pages.set(`${OTHER}/frame`, page(`<input name="password" type="password">`));
    await open(
      `${SITE}/embedded`,
      `<iframe src="${OTHER}/frame" style="width:400px;height:200px"></iframe>`,
    );
    const foreign = tab.frame({ url: `${OTHER}/frame` })!;
    await foreign.waitForLoadState();
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "crossSiteFrame",
      origin: OTHER,
    });
    expect(await foreign.locator("input").inputValue()).toBe("");
  });

  it("pins only an http(s) origin, in ASCII", async () => {
    await tab.setContent("<p>blank</p>");
    expect(await readLoginSite(cdp), "about:blank").toBeNull();
    await tab.goto("data:text/html,<input type=password>");
    expect(await readLoginSite(cdp), "data:").toBeNull();
    expect(await fillLogin(cdp, "null", { password: PASSWORD })).toEqual({
      outcome: "siteChanged",
      origin: "null",
    });

    pages.set("https://xn--bcher-kva.example.test/", page("<p>books</p>"));
    await tab.goto("https://bücher.example.test/");
    expect(await readLoginSite(cdp)).toBe("https://xn--bcher-kva.example.test");

    expect(loginOrigin("https://xn--bcher-kva.example.test")).toBe(
      "https://xn--bcher-kva.example.test",
    );
    for (const refused of [
      "null",
      "https://bücher.example.test",
      "https://login.example.test/path",
      "about:blank",
      "data:text/html,x",
      "blob:https://login.example.test/0f",
      "file:///etc",
      42,
    ]) {
      expect(loginOrigin(refused), String(refused)).toBeNull();
    }
  });

  it("refuses values that are not strings or are too long, and drops empty ones", () => {
    expect(loginValues({ username: USERNAME, password: "", oneTimeCode: undefined })).toEqual({
      username: USERNAME,
    });
    expect(loginValues({ username: "", password: "" })).toBeNull();
    expect(loginValues({ password: 42 })).toBeNull();
    expect(loginValues({ password: "x".repeat(4_097) })).toBeNull();
  });

  it("answers failed, with no detail, when the browser call throws", async () => {
    const throwing = {
      send: async () => {
        throw new Error(`Protocol error: ${PASSWORD}`);
      },
    } as unknown as CDPSession;
    const result = await fillLogin(throwing, SITE, { password: PASSWORD });
    expect(result).toEqual({ outcome: "failed" });
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
  });
});
