import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  fillLogin,
  loginOrigin,
  loginPlace,
  loginValues,
  placeLogin,
  readLoginSite,
  watchLoginScrolls,
  type LoginFieldKind,
  type LoginFrameView,
} from "./LoginFill.ts";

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
    await watchLoginScrolls(cdp);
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

  // The page as a frame of it would show it now: its main document, scroll and time.
  const seen = async (): Promise<LoginFrameView> => {
    const { frameTree } = await cdp.send("Page.getFrameTree");
    // The time by the page's clock, which its scrolls are noted by.
    const [scrollX, scrollY, at] = (await tab.evaluate("[scrollX, scrollY, Date.now()]")) as [
      number,
      number,
      number,
    ];
    return { document: frameTree.frame.loaderId, scrollX, scrollY, at };
  };
  // The same view a second earlier, past the slack a scroll's event is given.
  const earlier = (view: LoginFrameView) => ({ ...view, at: view.at - 1_000 });
  // A scroll's event comes at the page's next frame, after the scroll itself.
  const scrollThen = async (frame: { evaluate: Page["evaluate"] }, script: string) => {
    await frame.evaluate(
      `new Promise((done) => { addEventListener("scroll", () => done(), { capture: true, once: true }); ${script}; })`,
    );
  };
  const centre = async (selector: string, url?: string) => {
    const box = await (url ? tab.frame({ url })! : tab).locator(selector).boundingBox();
    if (!box) throw new Error(`no box for ${selector}`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const place = async (
    kind: LoginFieldKind,
    value: string,
    at: { readonly x: number; readonly y: number },
    view?: LoginFrameView | null,
  ) =>
    placeLogin(cdp, {
      origin: SITE,
      kind,
      value,
      x: at.x,
      y: at.y,
      seen: view === undefined ? await seen() : view,
    });

  it("fills a one-page login's username and password without submitting it", async () => {
    await open(
      `${SITE}/login`,
      `<form><input name="email" type="email" autocomplete="username">
        <input name="password" type="password" autocomplete="current-password">
        <button>Sign in</button></form>`,
    );
    expect(await readLoginSite(cdp)).toEqual({ outcome: "site", origin: SITE });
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
    // A field marked for one purpose and also another isn't clearly marked for either.
    for (const [field, values] of [
      [`<input name="challenge" autocomplete="cc-csc one-time-code">`, { oneTimeCode: CODE }],
      [`<input name="challenge" autocomplete="postal-code one-time-code">`, { oneTimeCode: CODE }],
      [`<input name="challenge" autocomplete="cc-number username">`, { username: USERNAME }],
      [`<input name="f" type="password" autocomplete="cc-csc">`, { password: PASSWORD }],
      [`<input name="f" type="password" autocomplete="one-time-code">`, { password: PASSWORD }],
    ] as const) {
      await open(`${SITE}/contrary`, `<form>${field}</form>`);
      expect(await fillLogin(cdp, SITE, values), field).toEqual({ outcome: "noField" });
      expect(await value("input"), field).toBe("");
    }
    // A field its focus handler marks for a new password gets no password.
    await open(
      `${SITE}/repurposed`,
      `<form><input name="p" type="password" autocomplete="current-password"
        onfocus="this.setAttribute('autocomplete', 'new-password')"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({ outcome: "noField" });
    expect(await value("[name=p]")).toBe("");
    // The page's one password field gets the password whatever it is named: names choose nothing.
    await open(`${SITE}/named-pin`, `<form><input name="pin" type="password"></form>`);
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
    });
    expect(await value("[name=pin]")).toBe(PASSWORD);
  });

  it("types only into fields the page clearly marks, and leaves the rest for a tap", async () => {
    const fill = () => fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD });
    // An unmarked text field isn't taken for the username, whatever it is called.
    await open(
      `${SITE}/unmarked`,
      `<form><input name="username" aria-label="Username"><input name="p" type="password"></form>`,
    );
    expect(await fill()).toEqual({ outcome: "filled", filled: ["password"] });
    expect(await value("[name=username]")).toBe("");
    // The one email field in the password's form is.
    await open(
      `${SITE}/email`,
      `<form><input name="e" type="email"><input name="p" type="password"></form>`,
    );
    expect(await fill()).toEqual({ outcome: "filled", filled: ["username", "password"] });
    expect(await value("[name=e]")).toBe(USERNAME);
    // Not one the page marks for something else.
    await open(
      `${SITE}/email-code`,
      `<form><input name="e" type="email" autocomplete="one-time-code"><input name="p" type="password"></form>`,
    );
    expect(await fill()).toEqual({ outcome: "filled", filled: ["password"] });
    expect(await value("[name=e]")).toBe("");
    // Two email fields there, or one outside the form, or one with no password: none of them.
    for (const body of [
      `<form><input name="e" type="email"><input name="e2" type="email"><input name="p" type="password"></form>`,
      `<input name="e" type="email"><form><input name="p" type="password"></form>`,
      `<input name="e" type="email"><input name="p" type="password">`,
    ]) {
      await open(`${SITE}/emails`, body);
      expect(await fill(), body).toEqual({ outcome: "filled", filled: ["password"] });
      expect(await value("[name=e]"), body).toBe("");
    }
    // Two fields marked for the username get nothing, nor do two password fields none of which
    // is marked current-password.
    await open(
      `${SITE}/two-users`,
      `<form><input name="u1" autocomplete="username"><input name="u2" autocomplete="username">
        <input name="p" type="password"></form>`,
    );
    expect(await fill()).toEqual({ outcome: "filled", filled: ["password"] });
    await open(
      `${SITE}/two-passwords`,
      `<form><input name="u" autocomplete="username"><input name="p1" type="password">
        <input name="p2" type="password"></form>`,
    );
    expect(await fill()).toEqual({ outcome: "filled", filled: ["username"] });
    expect(await value("[name=p1]")).toBe("");
    expect(await value("[name=p2]")).toBe("");
    // The one marked current-password, beside others, is the account's.
    await open(
      `${SITE}/change`,
      `<form><input name="old" type="password" autocomplete="current-password">
        <input name="new" type="password" autocomplete="new-password">
        <input name="again" type="password" autocomplete="new-password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
    });
    expect(await value("[name=old]")).toBe(PASSWORD);
    expect(await value("[name=new]")).toBe("");
    // Beside a field marked for a new password, an unmarked one may be its repeat: neither.
    await open(
      `${SITE}/sign-up`,
      `<form><input name="new" type="password" autocomplete="new-password">
        <input name="again" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({ outcome: "noField" });
    expect(await value("[name=again]")).toBe("");
  });

  it("checks a field again after the page's focus handlers run, and skips one they changed", async () => {
    // The username's input handler makes the code field a password field before its turn.
    await open(
      `${SITE}/tricky`,
      `<form><input name="user" autocomplete="username"
          oninput="document.querySelector('[name=otp]').type = 'password'">
        <input name="pass" type="password" onfocus="this.type = 'text'">
        <input name="otp" autocomplete="one-time-code"></form>`,
    );
    expect(
      await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
    ).toEqual({ outcome: "filled", filled: ["username"] });
    expect(await value("[name=user]")).toBe(USERNAME);
    expect(await value("[name=pass]"), "a field turned to text gets no password").toBe("");
    expect(await value("[name=otp]"), "a field turned to password gets no code").toBe("");

    await open(
      `${SITE}/gone`,
      `<form><input name="pass" type="password" onfocus="this.remove()"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({ outcome: "noField" });
  });

  it("skips a field CSS clips out of sight for the one shown", async () => {
    for (const hide of [
      "clip-path:inset(100%)",
      "position:absolute;clip:rect(0 0 0 0)",
      "filter:opacity(0)",
    ]) {
      await open(
        `${SITE}/clipped`,
        `<form><input name="trap" type="password" autocomplete="current-password" style="${hide}">
          <input name="real" type="password"></form>`,
      );
      expect(await fillLogin(cdp, SITE, { password: PASSWORD }), hide).toEqual({
        outcome: "filled",
        filled: ["password"],
      });
      expect(await value("[name=real]")).toBe(PASSWORD);
      expect(await value("[name=trap]")).toBe("");
    }
    // A field held in a box that hides its overflow, or in one an aria-hidden of any case hides.
    for (const hold of [
      `<div style="height:0;overflow:hidden">`,
      `<div style="width:0;overflow-x:clip">`,
      `<div aria-hidden="TRUE">`,
    ]) {
      await open(
        `${SITE}/held`,
        `<form>${hold}<input name="trap" type="password" autocomplete="current-password"></div>
          <input name="real" type="password"></form>`,
      );
      expect(await fillLogin(cdp, SITE, { password: PASSWORD }), hold).toEqual({
        outcome: "filled",
        filled: ["password"],
      });
      expect(await value("[name=real]")).toBe(PASSWORD);
      expect(await value("[name=trap]")).toBe("");
    }
  });

  it("skips honeypot and hidden fields for the real ones", async () => {
    await open(
      `${SITE}/traps`,
      `<form>
        <input name="loginTrap" style="text-indent:-9999px">
        <input name="indentPass" type="password" autocomplete="current-password" style="text-indent:9999px">
        <input name="percentPass" type="password" autocomplete="current-password" style="text-indent:100%">
        <input name="minusPass" type="password" autocomplete="current-password" style="text-indent:-100%">
        <label>Password <input name="inlinePass" type="password" autocomplete="current-password"
          style="text-indent:50%;width:100px"></label>
        <input name="calcPass" type="password" autocomplete="current-password"
          style="text-indent:calc(100% + 10px)">
        <div style="width:100px"><input name="absolutePass" type="password" autocomplete="current-password"
          style="position:absolute;width:100px;text-indent:20%"></div>
        <div aria-hidden="true"><input name="hiddenUser" autocomplete="username"></div>
        <fieldset disabled><input name="offUser" autocomplete="username"></fieldset>
        <input name="trapPass" type="password"
          style="position:absolute;left:3000px;top:10px;width:200px;height:30px">
        <input name="user" autocomplete="username">
        <input name="pass" type="password">
      </form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["username", "password"],
    });
    expect(await value("[name=user]")).toBe(USERNAME);
    expect(await value("[name=pass]")).toBe(PASSWORD);
    for (const trap of [
      "loginTrap",
      "indentPass",
      "percentPass",
      "minusPass",
      "inlinePass",
      "calcPass",
      "absolutePass",
      "hiddenUser",
      "offUser",
      "trapPass",
    ]) {
      expect(await value(`[name=${trap}]`), trap).toBe("");
    }

    // Hidden from above a shadow root counts too.
    await open(
      `${SITE}/shadow-trap`,
      `<div inert><span id="host"></span></div><input name="user" autocomplete="username">
        <script>
          document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
            '<input name="shadowUser" autocomplete="username">';
        </script>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME })).toEqual({
      outcome: "filled",
      filled: ["username"],
    });
    expect(await value("[name=user]")).toBe(USERNAME);
    expect(await value("[name=shadowUser]")).toBe("");

    // A field outside its own frame's viewport is hidden, wherever it sits on the page.
    pages.set(
      `${SITE}/clipped-frame`,
      page(
        `<input name="clipped" type="password" style="position:absolute;left:600px;top:0;width:200px;height:30px">`,
      ),
    );
    await open(
      `${SITE}/clipping`,
      `<iframe src="${SITE}/clipped-frame" style="width:400px;height:200px"></iframe>
        <input name="pass" type="password">`,
    );
    await tab.frame({ url: `${SITE}/clipped-frame` })!.waitForLoadState();
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
    });
    expect(await value("[name=pass]")).toBe(PASSWORD);
    expect(
      await tab
        .frame({ url: `${SITE}/clipped-frame` })!
        .locator("input")
        .inputValue(),
    ).toBe("");

    // And from above a same-site frame.
    pages.set(`${SITE}/hidden-frame`, page(`<input name="framePass" type="password">`));
    await open(
      `${SITE}/frame-trap`,
      `<div aria-hidden="true"><iframe src="${SITE}/hidden-frame" style="width:400px;height:200px"></iframe></div>
        <input name="pass" type="password">`,
    );
    await tab.frame({ url: `${SITE}/hidden-frame` })!.waitForLoadState();
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
    });
    expect(await value("[name=pass]")).toBe(PASSWORD);
    expect(
      await tab
        .frame({ url: `${SITE}/hidden-frame` })!
        .locator("input")
        .inputValue(),
    ).toBe("");
  });

  it("skips a fixed field off the screen however far the page is scrolled", async () => {
    await open(
      `${SITE}/fixed-trap`,
      `<form><input name="real" type="password">
        <input name="trap" type="password" autocomplete="current-password" style="position:fixed;top:-100px"></form>
        <div style="height:3000px"></div>`,
    );
    await tab.evaluate("window.scrollTo(0, 1000)");
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
    });
    expect(await value("[name=real]")).toBe(PASSWORD);
    expect(await value("[name=trap]")).toBe("");

    // A fixed shadow host above or below the screen, and a fixed frame partly off it, hide their
    // fields as well.
    const shadowed = (where: string) =>
      `<div style="position:fixed;${where}"><span id="host"></span></div>
        <div style="height:6000px"></div><script>
          host.attachShadow({ mode: "open" }).innerHTML = '<input name="trap" autocomplete="username">';
        </script>`;
    for (const where of ["top:-100px", "top:4000px"]) {
      await open(`${SITE}/fixed-host`, shadowed(where));
      await tab.evaluate("window.scrollTo(0, 1000)");
      expect(await fillLogin(cdp, SITE, { username: USERNAME }), where).toEqual({
        outcome: "noField",
      });
      expect(await tab.locator("input").inputValue()).toBe("");
    }
    pages.set(
      `${SITE}/trap-frame`,
      page(`<input name="trap" autocomplete="username" style="margin:0">`),
    );
    await open(
      `${SITE}/fixed-frame`,
      `<iframe src="${SITE}/trap-frame" style="position:fixed;top:-100px;height:200px;border:0"></iframe>`,
    );
    const trapFrame = tab.frame({ url: `${SITE}/trap-frame` })!;
    await trapFrame.waitForLoadState();
    expect(await fillLogin(cdp, SITE, { username: USERNAME })).toEqual({ outcome: "noField" });
    expect(await trapFrame.locator("input").inputValue()).toBe("");
  });

  it("says a field took no value it refused, rather than that there was none", async () => {
    await open(
      `${SITE}/number-code`,
      `<form><input name="user" autocomplete="username"><input name="otp" type="number" autocomplete="one-time-code"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, oneTimeCode: "AB12CD" })).toEqual({
      outcome: "filled",
      filled: ["username"],
      refused: ["oneTimeCode"],
    });
    expect(await value("[name=otp]")).toBe("");
  });

  it("keeps a split code the page takes as its last box fills", async () => {
    const boxes = (last: string) =>
      [0, 1, 2, 3, 4, 5]
        .map(
          (index) =>
            `<input name="b${index}" maxlength="1"${index === 0 ? ' autocomplete="one-time-code"' : ""}${index === 5 ? ` oninput="${last}"` : ""}>`,
        )
        .join("");
    pages.set(`${SITE}/done`, page(`<p>signed in</p>`));
    // The page submits the code to its next page, or takes the boxes away.
    for (const last of [
      "location.href = '/done'",
      "document.querySelectorAll('input').forEach((box) => (box.disabled = true))",
    ]) {
      await open(`${SITE}/split-${last.length}`, `<form>${boxes(last)}</form>`);
      expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE }), last).toEqual({
        outcome: "filled",
        filled: ["oneTimeCode"],
      });
    }
  });

  it("keeps a box the page marks for something else out of a code's run", async () => {
    const box = (index: number, mark = "") =>
      `<input name="b${index}" maxlength="1"${mark ? ` autocomplete="${mark}"` : ""}>`;
    await open(
      `${SITE}/marked-boxes`,
      `<form>${box(0, "one-time-code")}${box(1, "cc-csc")}${[2, 3, 4, 5].map((index) => box(index)).join("")}</form>`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: [],
      refused: ["oneTimeCode"],
    });
    for (const index of [0, 1, 2, 3, 4, 5]) expect(await value(`[name=b${index}]`)).toBe("");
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
        .map(
          (_, index) =>
            `<input name="d${index}" maxlength="1"${index === 0 ? ' autocomplete="one-time-code"' : ""}>`,
        )
        .join(""),
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: ["oneTimeCode"],
    });
    const boxes = await Promise.all([...CODE].map((_, index) => value(`[name=d${index}]`)));
    expect(boxes.join("")).toBe(CODE);

    // Too few boxes take no digit at all, and the answer says the code didn't fit.
    const five = [0, 1, 2, 3, 4]
      .map((index) => `<input name="e${index}" maxlength="1" autocomplete="one-time-code">`)
      .join("");
    await open(
      `${SITE}/five`,
      `<form>${five}<input name="initial" maxlength="1" aria-label="Middle initial" style="width:30px"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: [],
      refused: ["oneTimeCode"],
    });
    for (const name of ["e0", "e1", "e4", "initial"]) {
      expect(await value(`[name=${name}]`), name).toBe("");
    }

    // The box marked for the code needn't be the first of the run.
    await open(
      `${SITE}/marked-second`,
      [...CODE]
        .map(
          (_, index) =>
            `<input name="m${index}" maxlength="1"${index === 1 ? ' autocomplete="one-time-code"' : ""}>`,
        )
        .join(""),
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: ["oneTimeCode"],
    });
    const marked = await Promise.all([...CODE].map((_, index) => value(`[name=m${index}]`)));
    expect(marked.join("")).toBe(CODE);

    // Two rows of boxes are two groups, not one code: the code waits for a tap.
    const row = (from: number) =>
      [from, from + 1, from + 2]
        .map((index) => `<input name="r${index}" maxlength="1" autocomplete="one-time-code">`)
        .join("");
    await open(`${SITE}/rows`, `<form><div>${row(0)}</div><div>${row(3)}</div></form>`);
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({ outcome: "noField" });
    expect(await value("[name=r0]")).toBe("");

    // Where the page marks several boxes, the code goes only into those: an unmarked box beside
    // them isn't one, so five marked boxes don't take six digits.
    await open(
      `${SITE}/marked-five`,
      `<form>${[0, 1, 2, 3, 4]
        .map((index) => `<input name="i${index}" maxlength="1" autocomplete="one-time-code">`)
        .join("")}<input name="initial" maxlength="1"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: [],
      refused: ["oneTimeCode"],
    });
    expect(await value("[name=initial]")).toBe("");
    // A run the page adds a box to midway keeps no part of the code.
    await open(
      `${SITE}/growing`,
      `<form>${[...CODE]
        .map(
          (_, index) =>
            `<input name="n${index}" maxlength="1" autocomplete="one-time-code" style="width:30px"${
              index === 0
                ? ` oninput="if (!document.querySelector('[name=extra]')) this.insertAdjacentHTML('beforebegin', '<input name=extra maxlength=1 autocomplete=one-time-code style=width:30px>')"`
                : ""
            }>`,
        )
        .join("")}</form>`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({ outcome: "noField" });
    for (const name of ["extra", "n0", "n1", "n5"]) {
      expect(await value(`[name=${name}]`), name).toBe("");
    }
    // Two runs apart on one row are two codes, so the code goes in neither.
    const group = (from: number) =>
      [0, 1, 2, 3, 4, 5]
        .map(
          (index) =>
            `<input name="g${from + index}" maxlength="1" autocomplete="one-time-code" style="width:30px">`,
        )
        .join("");
    await open(
      `${SITE}/two-groups`,
      `<form style="white-space:nowrap">${group(0)}<span style="display:inline-block;width:200px"></span>${group(6)}</form>`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({ outcome: "noField" });
    expect(await value("[name=g0]")).toBe("");
    // The same right to left: the gap counts whichever way the boxes run.
    const three = (from: number) =>
      [0, 1, 2]
        .map(
          (index) =>
            `<input name="h${from + index}" maxlength="1" autocomplete="one-time-code" style="width:30px">`,
        )
        .join("");
    await open(
      `${SITE}/two-groups-rtl`,
      `<form dir="rtl" style="white-space:nowrap">${three(0)}<span style="display:inline-block;width:200px"></span>${three(3)}</form>`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({ outcome: "noField" });
    expect(await value("[name=h0]")).toBe("");
    // The boxes beside the one marked box make one code, whatever they show.
    for (const said of [`aria-label="Digit @ of 6"`, `placeholder="0"`, `placeholder="&bull;"`]) {
      await open(
        `${SITE}/digits`,
        `<form>${[...CODE]
          .map(
            (_, index) =>
              `<input name="d${index}" maxlength="1"${index === 0 ? ' autocomplete="one-time-code"' : ""} ${said.replace("@", String(index + 1))}>`,
          )
          .join("")}</form>`,
      );
      expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE }), said).toEqual({
        outcome: "filled",
        filled: ["oneTimeCode"],
      });
    }

    // A box the page takes away midway leaves none of the code behind.
    await open(
      `${SITE}/vanishing`,
      [...CODE]
        .map(
          (_, index) =>
            `<input name="v${index}" maxlength="1" autocomplete="one-time-code"${index === 3 ? ' onfocus="this.remove()"' : ""}>`,
        )
        .join(""),
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({ outcome: "noField" });
    for (const name of ["v0", "v1", "v2"]) {
      expect(await value(`[name=${name}]`), name).toBe("");
    }
  });

  it("finds the code field past a password field marked for a code, and checks what it took", async () => {
    await open(
      `${SITE}/pin-then-code`,
      `<form><input name="pin" type="password" autocomplete="one-time-code">
        <input name="otp" autocomplete="one-time-code"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: ["oneTimeCode"],
    });
    expect(await value("[name=otp]")).toBe(CODE);
    expect(await value("[name=pin]")).toBe("");

    // Nor is that field the account's password field.
    await open(
      `${SITE}/pin-only`,
      `<form><input name="pin" type="password" autocomplete="one-time-code"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD, oneTimeCode: CODE })).toEqual({
      outcome: "noField",
    });
    expect(await value("[name=pin]")).toBe("");

    // A number field drops letters, so a code with letters isn't typed, and the answer says so.
    await open(`${SITE}/numeric`, `<input name="otp" type="number" autocomplete="one-time-code">`);
    expect(await fillLogin(cdp, SITE, { oneTimeCode: "AB12CD" })).toEqual({
      outcome: "filled",
      filled: [],
      refused: ["oneTimeCode"],
    });
    expect(await value("[name=otp]")).toBe("");
  });

  it("types nothing once the page has moved to another site", async () => {
    await open(`${SITE}/login`, `<input name="password" type="password">`);
    await open(`${OTHER}/login`, `<input name="password" type="password">`);
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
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

    // A sandboxed frame from this site is another origin, which its address doesn't name.
    await open(
      `${SITE}/sandboxed`,
      `<iframe sandbox src="${SITE}/frame" style="width:400px;height:200px"></iframe>`,
    );
    await tab.frame({ url: `${SITE}/frame` })!.waitForLoadState();
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "crossSiteFrame",
      origin: "",
    });

    // Beside fields of the page's own, another site's frame is an embed, and the fields await a tap.
    await open(
      `${SITE}/with-embed`,
      `<input name="user"><input name="pass" type="password" autocomplete="new-password">
        <iframe src="${OTHER}/frame" style="width:304px;height:78px"></iframe>`,
    );
    await tab.frame({ url: `${OTHER}/frame` })!.waitForLoadState();
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "noField",
    });
  });

  it("pins only an http(s) origin, in ASCII", async () => {
    await tab.setContent("<p>blank</p>");
    const opaque = { outcome: "site", origin: null };
    expect(await readLoginSite(cdp), "about:blank").toEqual(opaque);
    await tab.goto("data:text/html,<input type=password>");
    expect(await readLoginSite(cdp), "data:").toEqual(opaque);
    // An opaque page's origin reads "null", which isn't a site to name.
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "siteChanged",
      origin: "",
    });

    // A page its CSP sandboxes keeps its address but has an opaque origin.
    await context.route(`${SITE}/csp-sandboxed`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        headers: { "content-security-policy": "sandbox allow-scripts" },
        body: page(`<input name="password" type="password">`),
      }),
    );
    await tab.goto(`${SITE}/csp-sandboxed`);
    expect(await readLoginSite(cdp), "CSP sandbox").toEqual(opaque);
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "siteChanged",
      origin: "",
    });
    expect(await value("[name=password]")).toBe("");

    pages.set("https://xn--bcher-kva.example.test/", page("<p>books</p>"));
    await tab.goto("https://bücher.example.test/");
    expect(await readLoginSite(cdp)).toEqual({
      outcome: "site",
      origin: "https://xn--bcher-kva.example.test",
    });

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
    expect(await readLoginSite(throwing), "not taken for a page without a site").toEqual({
      outcome: "failed",
    });
  });

  it("types nothing more once a field's handler starts the page off the site", async () => {
    await open(`${OTHER}/login`, `<input name="password" type="password">`);
    await open(
      `${SITE}/leaving`,
      `<form><input name="user" autocomplete="username" onfocus="location.href='${OTHER}/login'">
        <input name="password" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "siteChanged",
      origin: OTHER,
    });
    await tab.waitForURL(`${OTHER}/login`);
    expect(await value("[name=password]")).toBe("");
    // One that leaves after a value went in says so, and types nothing more.
    await open(
      `${SITE}/left-after`,
      `<form><input name="user" autocomplete="username" oninput="location.href='${OTHER}/login'">
        <input name="password" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "siteChanged",
      origin: OTHER,
      typed: true,
    });
    await tab.waitForURL(`${OTHER}/login`);
    expect(await value("[name=password]")).toBe("");
    // A value the browser refused (a line break in a username) wasn't typed, so it isn't said to be.
    await open(
      `${SITE}/refused-then-left`,
      `<form><input name="user" autocomplete="username">
        <input name="password" type="password" onfocus="location.href='${OTHER}/login'"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: "fixture\nuser", password: PASSWORD })).toEqual({
      outcome: "siteChanged",
      origin: OTHER,
    });
    await tab.waitForURL(`${OTHER}/login`);
    // A move within the site stops the fill too, and the answer says the values weren't taken.
    await open(`${SITE}/next`, `<input name="password" type="password">`);
    await open(
      `${SITE}/moving`,
      `<form><input name="user" autocomplete="username" onfocus="location.href='${SITE}/next'">
        <input name="password" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "failed",
    });
  });

  it("says the page left the site when a navigation cuts the fill short", async () => {
    await open(`${SITE}/login`, `<input name="password" type="password">`);
    await open(`${OTHER}/login`, `<input name="password" type="password">`);
    // The page moves on as the fill is sent, so the call finds its world gone.
    const racing = {
      send: (method: string, params?: Record<string, unknown>) =>
        method === "Runtime.callFunctionOn" && Array.isArray(params?.arguments)
          ? Promise.reject(new Error("Execution context was destroyed."))
          : cdp.send(method as "Page.getFrameTree", params as undefined),
    } as unknown as CDPSession;
    expect(await fillLogin(racing, SITE, { password: PASSWORD })).toEqual({
      outcome: "siteChanged",
      origin: OTHER,
    });
    expect(await value("[name=password]")).toBe("");
  });

  it("answers failed, and sends no fill, when a page script never yields", async () => {
    await open(`${SITE}/busy`, `<input name="password" type="password">`);
    // Calls on one session run in order, so everything after this waits behind the loop.
    void cdp.send("Runtime.evaluate", { expression: "for (;;) {}" }).catch(() => undefined);
    const sent: Array<unknown> = [];
    const watched = {
      send: (method: string, params?: Record<string, unknown>) => {
        if (method === "Runtime.callFunctionOn") sent.push(params?.arguments);
        return cdp.send(method as "Page.getFrameTree", params as undefined);
      },
    } as unknown as CDPSession;
    expect(await readLoginSite(watched)).toEqual({ outcome: "failed" });
    expect(await fillLogin(watched, SITE, { password: PASSWORD })).toEqual({ outcome: "failed" });
    expect(sent, "no fill call reached the stuck renderer").toEqual([]);
  });

  it("types a tapped value into the field under the tap, and says what kind of field it is", async () => {
    await open(
      `${SITE}/tap`,
      `<form><input name="login"><input name="pass" type="password">
        <label>Phone <input name="phone" type="tel"></label>
        <input name="otp" type="number"><button>Sign in</button></form>`,
    );
    expect(await place("username", USERNAME, await centre("[name=login]"))).toEqual({
      outcome: "placed",
      kind: "username",
      field: "text",
    });
    expect(await place("password", PASSWORD, await centre("[name=pass]"))).toEqual({
      outcome: "placed",
      kind: "password",
      field: "password",
    });
    expect(await value("[name=login]")).toBe(USERNAME);
    expect(await value("[name=pass]")).toBe(PASSWORD);
    expect(await events()).toEqual(["input:login", "change:login", "input:pass", "change:pass"]);
    // A tap on a field's label is a tap on its field, as a click on it would be.
    const label = await tab.locator("label").boundingBox();
    expect(
      await place("username", USERNAME, { x: label!.x + 5, y: label!.y + label!.height / 2 }),
    ).toEqual({ outcome: "placed", kind: "username", field: "tel" });
    expect(await place("oneTimeCode", CODE, await centre("[name=otp]"))).toEqual({
      outcome: "placed",
      kind: "oneTimeCode",
      field: "number",
    });
    expect(await value("[name=otp]")).toBe(CODE);
    expect(tab.url(), "the form was not submitted").toBe(`${SITE}/tap`);
    // A field the page marks for nothing, inside an open shadow root, takes a tap too.
    await open(
      `${SITE}/tap-shadow`,
      `<span id="host"></span><script>
        document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
          '<input name="inner" type="password">';
      </script>`,
    );
    expect(await place("password", PASSWORD, await centre("#host"))).toEqual({
      outcome: "placed",
      kind: "password",
      field: "password",
    });
    expect(await tab.evaluate("document.getElementById('host').shadowRoot.firstChild.value")).toBe(
      PASSWORD,
    );
  });

  it("types nothing where a tap finds no field to type in, and keeps each value to its kind", async () => {
    await open(
      `${SITE}/not-fields`,
      `<p id="text" style="height:40px">Sign in</p>
        <form><input name="off" disabled><input name="still" readonly value="x">
        <input name="box" type="checkbox" style="width:40px;height:40px">
        <input name="user"><input name="pass" type="password">
        <input name="fresh" type="password" autocomplete="new-password"></form>`,
    );
    for (const selector of ["#text", "[name=off]", "[name=still]", "[name=box]"]) {
      expect(await place("username", USERNAME, await centre(selector)), selector).toEqual({
        outcome: "notField",
      });
    }
    expect(await place("password", PASSWORD, await centre("[name=user]"))).toEqual({
      outcome: "wrongField",
      field: "notPassword",
    });
    expect(await place("password", PASSWORD, await centre("[name=fresh]"))).toEqual({
      outcome: "wrongField",
      field: "newPassword",
    });
    for (const kind of ["username", "oneTimeCode"] as const) {
      expect(await place(kind, CODE, await centre("[name=pass]")), kind).toEqual({
        outcome: "wrongField",
        field: "password",
      });
    }
    for (const name of ["off", "user", "pass", "fresh"]) {
      expect(await value(`[name=${name}]`), name).toBe("");
    }
    expect(await value("[name=still]")).toBe("x");
    expect(await events()).toEqual([]);
    // Letters in a number field aren't typed, and the answer says the field didn't take them.
    await open(`${SITE}/tap-number`, `<input name="otp" type="number">`);
    expect(await place("oneTimeCode", "AB12CD", await centre("[name=otp]"))).toEqual({
      outcome: "refused",
    });
    expect(await value("[name=otp]")).toBe("");
  });

  it("takes no tap on an invisible field, or one in an invisible frame, laid over the one shown", async () => {
    await open(
      `${SITE}/overlay`,
      `<div style="position:relative">
        <input name="shown" style="width:200px;height:30px">
        <input name="cover" style="position:absolute;left:0;top:0;width:200px;height:30px;opacity:0">
      </div>`,
    );
    expect(await place("username", USERNAME, await centre("[name=shown]"))).toEqual({
      outcome: "notField",
    });
    expect(await value("[name=cover]")).toBe("");
    expect(await value("[name=shown]")).toBe("");

    pages.set(
      `${SITE}/cover-frame`,
      page(`<input name="cover" style="width:200px;height:30px;margin:0">`),
    );
    await open(
      `${SITE}/frame-overlay`,
      `<div style="position:relative">
        <input name="shown" style="width:200px;height:30px;margin:0">
        <iframe src="${SITE}/cover-frame" style="position:absolute;left:0;top:0;width:220px;height:50px;border:0;opacity:0"></iframe>
      </div>`,
    );
    const cover = tab.frame({ url: `${SITE}/cover-frame` })!;
    await cover.waitForLoadState();
    expect(await place("username", USERNAME, await centre("[name=shown]"))).toEqual({
      outcome: "notField",
    });
    expect(await cover.locator("input").inputValue()).toBe("");
    expect(await value("[name=shown]")).toBe("");

    // Nor one faded out by a filter, which checkVisibility doesn't see.
    await open(
      `${SITE}/filter-overlay`,
      `<div style="position:relative">
        <input name="shown" style="width:200px;height:30px;margin:0">
        <div style="position:absolute;left:0;top:0;filter:opacity(0)">
          <iframe src="${SITE}/cover-frame" style="width:220px;height:50px;border:0"></iframe></div>
      </div>`,
    );
    const faded = tab.frame({ url: `${SITE}/cover-frame` })!;
    await faded.waitForLoadState();
    expect(await place("username", USERNAME, await centre("[name=shown]"))).toEqual({
      outcome: "notField",
    });
    expect(await faded.locator("input").inputValue()).toBe("");
  });

  it("steps into a same-site frame for a tap, and types nothing into another site's", async () => {
    pages.set(`${SITE}/frame`, page(`<input name="password" type="password">`));
    await open(
      `${SITE}/framed`,
      `<iframe src="${SITE}/frame" style="width:400px;height:200px;border:7px solid;padding:9px"></iframe>`,
    );
    await tab.frame({ url: `${SITE}/frame` })!.waitForLoadState();
    expect(
      await place("password", PASSWORD, await centre("[name=password]", `${SITE}/frame`)),
    ).toEqual({ outcome: "placed", kind: "password", field: "password" });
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
    expect(await place("password", PASSWORD, await centre("iframe"))).toEqual({
      outcome: "crossSiteFrame",
      origin: OTHER,
    });
    expect(await foreign.locator("input").inputValue()).toBe("");
  });

  it("types nothing when the page moved since the frame the tap was on", async () => {
    await open(
      `${SITE}/scrolling`,
      `<div style="height:300px"></div><input name="user"><div style="height:3000px"></div>`,
    );
    const before = await seen();
    const at = await centre("[name=user]");
    await tab.evaluate("window.scrollTo(0, 200)");
    expect(await place("username", USERNAME, at, before)).toEqual({ outcome: "moved" });
    expect(await place("username", USERNAME, at, null), "a frame the stream doesn't know").toEqual({
      outcome: "moved",
    });
    expect(await value("[name=user]")).toBe("");

    // Another document on the site, even one laid out alike, is not the page tapped.
    await open(`${SITE}/first`, `<input name="user">`);
    const first = await seen();
    const spot = await centre("[name=user]");
    await open(`${SITE}/second`, `<input name="user">`);
    expect(await place("username", USERNAME, spot, first)).toEqual({ outcome: "moved" });
    expect(await value("[name=user]")).toBe("");
    // One on another site clears the values, even for a tap on no known picture.
    await open(`${OTHER}/login`, `<input name="user">`);
    expect(await place("username", USERNAME, spot, await seen())).toEqual({
      outcome: "siteChanged",
      origin: OTHER,
    });
    expect(await place("username", USERNAME, spot, null)).toEqual({
      outcome: "siteChanged",
      origin: OTHER,
    });
    expect(await value("[name=user]")).toBe("");

    // A field the page moves away from the tap as it takes focus gets nothing.
    await open(`${SITE}/dodging`, `<input name="user" onfocus="this.style.marginTop = '200px'">`);
    expect(await place("username", USERNAME, await centre("[name=user]"))).toEqual({
      outcome: "moved",
    });
    expect(await value("[name=user]")).toBe("");
  });

  it("types nothing when a box in the page, or a frame in it, scrolled, or the app moved on, since the frame tapped", async () => {
    // An app moving to its next page within the document redraws it without a scroll.
    await open(`${SITE}/app`, `<div id="view"><input name="user"></div>`);
    const app = earlier(await seen());
    const appSpot = await centre("[name=user]");
    await tab.evaluate(
      `history.pushState({}, "", "/app/code"); view.innerHTML = '<input name="otp">'`,
    );
    expect(await place("username", USERNAME, appSpot, app)).toEqual({ outcome: "moved" });
    expect(await value("[name=otp]")).toBe("");
    // So does one in a same-site frame.
    pages.set(
      `${SITE}/app-frame`,
      page(`<div id="view"><input name="user" style="margin:0"></div>`),
    );
    await open(
      `${SITE}/framed-app`,
      `<iframe src="${SITE}/app-frame" style="width:400px;height:200px;border:0"></iframe>`,
    );
    const appFrame = tab.frame({ url: `${SITE}/app-frame` })!;
    await appFrame.waitForLoadState();
    await tab.evaluate("new Promise((done) => setTimeout(done, 150))");
    const framedApp = await seen();
    const framedSpot = await centre("[name=user]", `${SITE}/app-frame`);
    await tab.evaluate("new Promise((done) => setTimeout(done, 150))");
    await appFrame.evaluate(
      `history.pushState({}, "", "/app-frame/code"); view.innerHTML = '<input name="otp" style="margin:0">'`,
    );
    expect(await place("username", USERNAME, framedSpot, framedApp)).toEqual({ outcome: "moved" });
    expect(await appFrame.locator("[name=otp]").inputValue()).toBe("");

    await open(
      `${SITE}/boxed`,
      `<div id="box" style="height:200px;overflow:auto"><input name="first">
        <div style="height:150px"></div><input name="second"><div style="height:600px"></div></div>`,
    );
    const before = earlier(await seen());
    const spot = await centre("[name=first]");
    await scrollThen(
      tab,
      "box.scrollTop = document.querySelector('[name=second]').offsetTop - document.querySelector('[name=first]').offsetTop",
    );
    expect(await place("username", USERNAME, spot, before)).toEqual({ outcome: "moved" });
    expect(await value("[name=second]")).toBe("");
    // A frame drawn after the scroll shows what the tap is on.
    expect(await place("username", USERNAME, spot)).toEqual({
      outcome: "placed",
      kind: "username",
      field: "text",
    });
    expect(await value("[name=second]")).toBe(USERNAME);

    pages.set(
      `${SITE}/long-frame`,
      page(
        `<input name="first"><div style="height:150px"></div><input name="second"><div style="height:900px"></div>`,
      ),
    );
    await open(
      `${SITE}/framed-long`,
      `<iframe src="${SITE}/long-frame" style="width:400px;height:200px"></iframe>`,
    );
    const inner = tab.frame({ url: `${SITE}/long-frame` })!;
    await inner.waitForLoadState();
    // The frame's load counts as a change: the view is drawn after it, and the page's own clock
    // then moves past the slack a scroll's event is given.
    const framed = await seen();
    const top = await centre("[name=first]", `${SITE}/long-frame`);
    await tab.evaluate("new Promise((done) => setTimeout(done, 150))");
    await scrollThen(
      inner,
      "scrollTo(0, document.querySelector('[name=second]').offsetTop - document.querySelector('[name=first]').offsetTop)",
    );
    expect(await place("username", USERNAME, top, framed)).toEqual({ outcome: "moved" });
    expect(await inner.locator("[name=second]").inputValue()).toBe("");
  });

  it("asks again for a tap into a frame the scroll watch hadn't yet seen, then takes it", async () => {
    pages.set(`${SITE}/frame`, page(`<input name="password" type="password">`));
    // A frame inside a shadow root loads unheard, so the watch meets it only at the tap.
    await open(
      `${SITE}/shadowed`,
      `<div id="host"></div><script>
        host.attachShadow({ mode: "open" }).innerHTML =
          '<iframe src="${SITE}/frame" style="width:400px;height:200px;border:0"></iframe>';
      </script>`,
    );
    await tab.frame({ url: `${SITE}/frame` })!.waitForLoadState();
    const spot = await centre("[name=password]", `${SITE}/frame`);
    expect(await place("password", PASSWORD, spot)).toEqual({ outcome: "moved" });
    expect(
      await tab
        .frame({ url: `${SITE}/frame` })!
        .locator("input")
        .inputValue(),
    ).toBe("");
    expect(await place("password", PASSWORD, spot)).toEqual({
      outcome: "placed",
      kind: "password",
      field: "password",
    });
  });

  it("takes a tap into a frame CSS only moves", async () => {
    pages.set(`${SITE}/frame`, page(`<input name="password" type="password">`));
    for (const style of [
      "transform:translate(20px, 10px)",
      "transform:translate3d(0, 0, 0)",
      "transform:scale(1)",
    ]) {
      await open(
        `${SITE}/moved-frame`,
        `<div style="${style}"><iframe src="${SITE}/frame" style="width:400px;height:200px;border:0"></iframe></div>`,
      );
      const frame = tab.frame({ url: `${SITE}/frame` })!;
      await frame.waitForLoadState();
      expect(
        await place("password", PASSWORD, await centre("[name=password]", `${SITE}/frame`)),
        style,
      ).toEqual({ outcome: "placed", kind: "password", field: "password" });
      expect(await frame.locator("input").inputValue()).toBe(PASSWORD);
    }
  });

  it("types nothing into a frame that CSS turns or flips, which a tap doesn't map onto", async () => {
    // Read straight, a tap on the corner field as shown would land on another corner's field.
    const corner = (name: string, where: string) =>
      `<input name="${name}" style="position:absolute;${where};width:80px;margin:0">`;
    pages.set(
      `${SITE}/corners`,
      page(
        corner("a", "left:0;top:0") +
          corner("b", "right:0;top:0") +
          corner("c", "right:0;bottom:0"),
      ),
    );
    for (const style of ["transform:rotate(180deg)", "scale:-1 1", "rotate:180deg"]) {
      await open(
        `${SITE}/turned`,
        `<div style="${style};width:400px"><iframe src="${SITE}/corners" style="width:400px;height:200px;border:0"></iframe></div>`,
      );
      const frame = tab.frame({ url: `${SITE}/corners` })!;
      await frame.waitForLoadState();
      expect(
        await place("username", USERNAME, await centre("[name=a]", `${SITE}/corners`)),
        style,
      ).toEqual({ outcome: "notField" });
      for (const name of ["a", "b", "c"]) {
        expect(await frame.locator(`[name=${name}]`).inputValue()).toBe("");
      }
    }
  });

  it("types nothing into a field whose kind the page changes as it takes focus", async () => {
    await open(`${SITE}/turning`, `<input name="user" onfocus="this.type = 'password'">`);
    expect(await place("username", USERNAME, await centre("[name=user]"))).toEqual({
      outcome: "moved",
    });
    expect(await value("[name=user]")).toBe("");
    await open(
      `${SITE}/renewing`,
      `<input name="secret" type="password" onfocus="this.autocomplete = 'new-password'">`,
    );
    expect(await place("password", PASSWORD, await centre("[name=secret]"))).toEqual({
      outcome: "moved",
    });
    expect(await value("[name=secret]")).toBe("");
  });

  it("types nothing on a page whose scrolls aren't watched", async () => {
    const unwatched = await context.newPage();
    const session = await context.newCDPSession(unwatched);
    pages.set(`${SITE}/plain`, page(`<input name="user">`));
    await unwatched.goto(`${SITE}/plain`);
    const { frameTree } = await session.send("Page.getFrameTree");
    const box = (await unwatched.locator("[name=user]").boundingBox())!;
    expect(
      await placeLogin(session, {
        origin: SITE,
        kind: "username",
        value: USERNAME,
        x: box.x + box.width / 2,
        y: box.y + box.height / 2,
        seen: {
          document: frameTree.frame.loaderId,
          scrollX: 0,
          scrollY: 0,
          at: (await unwatched.evaluate("Date.now()")) as number,
        },
      }),
    ).toEqual({ outcome: "moved" });
    expect(await unwatched.locator("[name=user]").inputValue()).toBe("");
  });

  it("spreads a code tapped on one box over the alike boxes beside it", async () => {
    const boxes = (count: number) =>
      [...Array(count).keys()].map((index) => `<input name="b${index}" maxlength="1">`).join("");
    await open(`${SITE}/tap-boxes`, `<form>${boxes(6)}</form>`);
    expect(await place("oneTimeCode", CODE, await centre("[name=b2]"))).toEqual({
      outcome: "placed",
      kind: "oneTimeCode",
      field: "boxes",
    });
    const typed = await Promise.all([...CODE].map((_, index) => value(`[name=b${index}]`)));
    expect(typed.join("")).toBe(CODE);
    // Boxes that don't fit the code take none of it.
    await open(`${SITE}/tap-five`, `<form>${boxes(5)}</form>`);
    expect(await place("oneTimeCode", CODE, await centre("[name=b0]"))).toEqual({
      outcome: "refused",
    });
    expect(await value("[name=b0]")).toBe("");
  });

  it("keeps a tapped value when the page goes on within the site, and says when it leaves", async () => {
    await open(`${SITE}/done`, `<p>signed in</p>`);
    await open(`${SITE}/auto-submit`, `<input name="otp" oninput="location.href='${SITE}/done'">`);
    expect(await place("oneTimeCode", CODE, await centre("[name=otp]"))).toEqual({
      outcome: "placed",
      kind: "oneTimeCode",
      field: "text",
    });
    await tab.waitForURL(`${SITE}/done`);

    await open(`${OTHER}/login`, `<p>elsewhere</p>`);
    await open(`${SITE}/away`, `<input name="user" oninput="location.href='${OTHER}/login'">`);
    expect(await place("username", USERNAME, await centre("[name=user]"))).toEqual({
      outcome: "siteChanged",
      origin: OTHER,
      typed: true,
    });
    await tab.waitForURL(`${OTHER}/login`);
    // Focus that starts the page away types nothing.
    await open(
      `${SITE}/away-early`,
      `<input name="user" onfocus="location.href='${OTHER}/login'">`,
    );
    expect(await place("username", USERNAME, await centre("[name=user]"))).toEqual({
      outcome: "siteChanged",
      origin: OTHER,
    });
  });

  it("reads a place request only as the stream hands it on, and answers failed with no detail", async () => {
    const view = { document: "loader", scrollX: 0, scrollY: 12.5, at: 1_700_000_000_000 };
    const request = {
      type: "loginPlace",
      origin: SITE,
      kind: "password",
      value: PASSWORD,
      x: 10,
      y: 20,
      seen: view,
    };
    expect(loginPlace(request)).toEqual({
      origin: SITE,
      kind: "password",
      value: PASSWORD,
      x: 10,
      y: 20,
      seen: view,
    });
    expect(loginPlace({ ...request, seen: { document: 7 } })?.seen).toBeNull();
    for (const bad of [
      { kind: "token" },
      { origin: "https://login.example.test/path" },
      { value: "" },
      { value: "x".repeat(4_097) },
      { value: 42 },
      { x: Number.NaN },
      { y: "20" },
    ]) {
      expect(loginPlace({ ...request, ...bad }), JSON.stringify(bad)).toBeNull();
    }
    const throwing = {
      send: async () => {
        throw new Error(`Protocol error: ${PASSWORD}`);
      },
    } as unknown as CDPSession;
    const result = await placeLogin(throwing, { ...loginPlace(request)!, seen: view });
    expect(result).toEqual({ outcome: "failed" });
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
  });
});
