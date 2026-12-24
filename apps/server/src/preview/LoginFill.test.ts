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
    expect(await readLoginSite(cdp)).toEqual({ outcome: "site", origin: SITE });
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["username", "password"],
      unsure: [],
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
      unsure: [],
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
      unsure: [],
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
    // A field whose mark, name or caption say contrary things gets nothing; nor does one only a
    // placeholder speaks for.
    for (const [field, values] of [
      [
        `<input name="challenge" autocomplete="one-time-code" aria-label="Username">`,
        { oneTimeCode: CODE },
      ],
      [
        `<input name="challenge" autocomplete="username" aria-label="Verification code">`,
        { username: USERNAME },
      ],
      [
        `<input name="challenge" type="email" aria-label="Verification code">`,
        { username: USERNAME },
      ],
      [`<input name="token" placeholder="Verification code">`, { oneTimeCode: CODE }],
      [`<input name="challenge" autocomplete="cc-csc one-time-code">`, { oneTimeCode: CODE }],
      [`<input name="challenge" autocomplete="postal-code one-time-code">`, { oneTimeCode: CODE }],
    ] as const) {
      await open(`${SITE}/contrary`, `<form>${field}</form>`);
      expect(await fillLogin(cdp, SITE, values), field).toEqual({ outcome: "noField" });
      expect(await value("input"), field).toBe("");
    }
    // A field its focus handler turns into a new-password field gets no password.
    await open(
      `${SITE}/repurposed`,
      `<form><input name="p" type="password" autocomplete="current-password"
        onfocus="this.setAttribute('autocomplete', 'new-password'); this.setAttribute('aria-label', 'New password')"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({ outcome: "noField" });
    expect(await value("[name=p]")).toBe("");
    // A field marked for a code but typed email says two contrary things: it gets nothing.
    await open(
      `${SITE}/email-code`,
      `<form><input name="c" type="email" autocomplete="one-time-code"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({ outcome: "noField" });
    expect(await value("[name=c]")).toBe("");
    // A masked field named or captioned for a code isn't the account's password field either.
    for (const field of [
      `<input name="code" type="password">`,
      `<input name="pin" type="password">`,
      `<input name="f" type="password" aria-label="Security code">`,
      `<input name="smsCode" type="password">`,
      `<label for="p">Enter the passcode we emailed you</label><input id="p" name="passcode" type="password">`,
      `<input name="f" type="password" placeholder="Security code">`,
      `<label for="p">Enter the <strong>code</strong> we sent</label><input id="p" name="f" type="password">`,
      `<input name="employee_code" type="password">`,
      `<input name="cvv" type="password" autocomplete="cc-csc">`,
      `<input name="f" type="password" autocomplete="cc-csc">`,
      `<input name="f" type="password" aria-label="Card number">`,
      `<input name="f" type="password" aria-label="Gift card PIN">`,
      `<label for="p"><span class="required">*</span> Verification code</label><input id="p" name="f" type="password">`,
      `<label for="p"><svg><title>Shield</title></svg>Verification code</label><input id="p" name="f" type="password">`,
    ]) {
      await open(`${SITE}/masked-code`, `<form>${field}</form>`);
      expect(await fillLogin(cdp, SITE, { password: PASSWORD }), field).toEqual({
        outcome: "noField",
      });
      expect(await value("input"), field).toBe("");
    }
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
    ).toEqual({ outcome: "filled", filled: ["username"], unsure: [] });
    expect(await value("[name=user]")).toBe(USERNAME);
    expect(await value("[name=pass]"), "a field turned to text gets no password").toBe("");
    expect(await value("[name=otp]"), "a field turned to password gets no code").toBe("");

    await open(
      `${SITE}/gone`,
      `<form><input name="pass" type="password" onfocus="this.remove()"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({ outcome: "noField" });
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
      unsure: [],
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
      unsure: [],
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
      unsure: [],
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
      unsure: [],
    });
    expect(await value("[name=pass]")).toBe(PASSWORD);
    expect(
      await tab
        .frame({ url: `${SITE}/hidden-frame` })!
        .locator("input")
        .inputValue(),
    ).toBe("");
  });

  it("takes a field marked as email for the username, even when its name says verification", async () => {
    await open(
      `${SITE}/verify`,
      `<form><input name="verificationEmail" type="email" aria-label="Email">
        <input name="pass" type="password">
        <input name="otp" autocomplete="one-time-code"></form>`,
    );
    expect(
      await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
    ).toEqual({ outcome: "filled", filled: ["username", "password", "oneTimeCode"], unsure: [] });
    expect(await value("[name=verificationEmail]")).toBe(USERNAME);
    expect(await value("[name=otp]")).toBe(CODE);

    // A code sent by email is still a code field.
    await open(
      `${SITE}/emailed-code`,
      `<form><input name="pass" type="password">
        <input name="code" aria-label="Email verification code"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD, oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: ["password", "oneTimeCode"],
      unsure: [],
    });
    expect(await value("[name=code]")).toBe(CODE);

    // Joined names count: email_otp and sms_otp are code fields.
    await open(
      `${SITE}/joined`,
      `<form><input name="email_otp"><input name="password" type="password"></form>`,
    );
    expect(
      await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
    ).toEqual({ outcome: "filled", filled: ["password", "oneTimeCode"], unsure: [] });
    expect(await value("[name=email_otp]")).toBe(CODE);
    await open(`${SITE}/sms`, `<input name="sms_otp">`);
    expect(await fillLogin(cdp, SITE, { username: USERNAME, oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: ["oneTimeCode"],
      unsure: [],
    });
    expect(await value("[name=sms_otp]")).toBe(CODE);

    // A name or label that says code, otp or pin makes a code field, never a username field.
    for (const field of [
      `<input name="phone_code" inputmode="numeric">`,
      `<input name="code" placeholder="Enter the code sent to your email">`,
      `<input name="email_pin" aria-label="Verification PIN">`,
      `<input name="pinInput">`,
      `<input name="pinNumber">`,
    ]) {
      await open(`${SITE}/says-code`, `<form>${field}</form>`);
      expect(await fillLogin(cdp, SITE, { username: USERNAME, oneTimeCode: CODE }), field).toEqual({
        outcome: "filled",
        filled: ["oneTimeCode"],
        unsure: [],
      });
      expect(await value("input"), field).toBe(CODE);
    }
    // A postal code is no sign-in code, and a masked verification PIN is no account password.
    await open(
      `${SITE}/not-codes`,
      `<form><input name="zipcode"><input name="email_pin" type="password" aria-label="Verification PIN"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD, oneTimeCode: CODE })).toEqual({
      outcome: "noField",
    });
    expect(await value("[name=zipcode]")).toBe("");
    expect(await value("[name=email_pin]")).toBe("");

    // An account named by a code is a username field.
    for (const field of [
      `<input name="employee_code" aria-label="Employee code">`,
      `<input name="code_client" aria-label="Code client">`,
    ]) {
      await open(
        `${SITE}/account-code`,
        `<form>${field}<input name="password" type="password"></form>`,
      );
      expect(
        await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
        field,
      ).toEqual({ outcome: "filled", filled: ["username", "password"], unsure: [] });
      expect(await value("input:not([type=password])"), field).toBe(USERNAME);
    }

    // A caption pointed to with aria-labelledby, or a placeholder, says it's no password field.
    for (const form of [
      `<label id="u">Username</label><input aria-labelledby="u" name="user">
        <span id="sv">Verification</span><span id="sc">code</span>
        <input aria-labelledby="sv sc" type="password" name="challenge">`,
      `<input name="user" autocomplete="username">
        <input name="challenge" type="password" placeholder="Verification code">`,
    ]) {
      await open(`${SITE}/captioned`, `<form>${form}</form>`);
      expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD }), form).toEqual({
        outcome: "filled",
        filled: ["username"],
        unsure: [],
      });
      expect(await value("[name=challenge]"), form).toBe("");
    }

    // A caption that promises a code doesn't make the username field the code field.
    await open(
      `${SITE}/promising-label`,
      `<form><label for="identifier">Email or username (we'll send you a one-time code)</label>
        <input id="identifier" name="identifier" type="text"><input name="password" type="password"></form>`,
    );
    expect(
      await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
    ).toEqual({ outcome: "filled", filled: ["username", "password"], unsure: [] });
    expect(await value("[name=identifier]")).toBe(USERNAME);

    // The same promise in an aria-label, while an aria-label that names a code still does.
    await open(
      `${SITE}/promising-aria`,
      `<form><input name="identifier" aria-label="Email or username (we'll send you a one-time code)">
        <input name="password" type="password"></form>`,
    );
    expect(
      await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
    ).toEqual({ outcome: "filled", filled: ["username", "password"], unsure: [] });
    expect(await value("[name=identifier]")).toBe(USERNAME);
    // An aside after a dash is helper text too, so the code doesn't go there; with a caption that
    // speaks of a code as well, only a field's own name says it's for the account.
    for (const dash of ["&#x2014;", "&#x2013;", "-"]) {
      await open(
        `${SITE}/dashed-aria`,
        `<form><input name="field" aria-label="Email or username ${dash} we'll send you a one-time code">
          <input name="password" type="password"></form>`,
      );
      expect(
        await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
        dash,
      ).toEqual({ outcome: "filled", filled: ["password"], unsure: [] });
      expect(await value("[name=field]"), dash).toBe("");
    }
    await open(
      `${SITE}/aria-code`,
      `<form><input name="c1" aria-label="Email verification code"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: ["oneTimeCode"],
      unsure: [],
    });
    expect(await value("[name=c1]")).toBe(CODE);

    // A code field's caption may mention where the code went.
    for (const name of ["verification", "token"]) {
      await open(
        `${SITE}/sent-to-email`,
        `<form><label for="v">Enter the code we sent to your email</label>
          <input id="v" name="${name}" inputmode="numeric"></form>`,
      );
      expect(await fillLogin(cdp, SITE, { username: USERNAME, oneTimeCode: CODE }), name).toEqual({
        outcome: "filled",
        filled: ["oneTimeCode"],
        unsure: [],
      });
      expect(await value("#v"), name).toBe(CODE);
    }
    // And an account field's caption may promise a code, whatever the account is called.
    for (const [name, caption] of [
      ["phone", "Phone number (we'll text you a one-time code)"],
      ["userId", "User ID (we'll send you a one-time code)"],
      ["login", "Login or phone (we'll send you a one-time code)"],
    ]) {
      await open(
        `${SITE}/account-promise`,
        `<form><label for="a">${caption}</label><input id="a" name="${name}" type="text">
          <input name="password" type="password"></form>`,
      );
      expect(
        await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
        name,
      ).toEqual({ outcome: "filled", filled: ["username", "password"], unsure: [] });
      expect(await value("#a"), name).toBe(USERNAME);
    }

    // Postal and country codes, in either word order, are no sign-in codes.
    await open(
      `${SITE}/addresses`,
      `<form><label for="cp">Code postal</label><input id="cp" name="cp">
        <label for="cc">Country/Region code</label><input id="cc" name="cc" type="tel"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({ outcome: "noField" });
    expect(await value("[name=cp]")).toBe("");
    expect(await value("[name=cc]")).toBe("");

    // A visible <label> names a field too.
    await open(
      `${SITE}/labelled`,
      `<form><label for="challenge">Verification code</label><input id="challenge" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD, oneTimeCode: CODE })).toEqual({
      outcome: "noField",
    });
    expect(await value("#challenge")).toBe("");

    // A placeholder that promises a code doesn't make the email field the code field.
    await open(
      `${SITE}/promise`,
      `<form><input name="email" placeholder="Enter your email to receive a one-time code">
        <input name="password" type="password"></form>`,
    );
    expect(
      await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
    ).toEqual({ outcome: "filled", filled: ["username", "password"], unsure: [] });
    expect(await value("[name=email]")).toBe(USERNAME);

    // Named for an email without saying so in its type, it still isn't the code field.
    await open(
      `${SITE}/verify-text`,
      `<form><input name="verificationEmail" aria-label="Email">
        <input name="otp" autocomplete="one-time-code"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: ["username", "oneTimeCode"],
      unsure: [],
    });
    expect(await value("[name=verificationEmail]")).toBe(USERNAME);
    expect(await value("[name=otp]")).toBe(CODE);
  });

  it("types a username into neither of two fields that fit, and says it's unsure", async () => {
    // With no form, a field in the password's part of the page is its username, and a header's
    // newsletter box is no rival; two such fields beside the password are unsure.
    await open(
      `${SITE}/formless`,
      `<header><input name="newsletter" type="email" placeholder="Email"></header>
        <div><input name="loginId" placeholder="Your id"><input name="password" type="password"></div>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["username", "password"],
      unsure: [],
    });
    expect(await value("[name=loginId]")).toBe(USERNAME);
    expect(await value("[name=newsletter]")).toBe("");
    // Boxes apart in the page's body are apart too; two fields in the password's box are unsure.
    await open(
      `${SITE}/formless-two`,
      `<div><input name="newsletter" type="email" placeholder="Email"></div>
        <div><input name="loginId" placeholder="Your id"><input name="password" type="password"></div>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["username", "password"],
      unsure: [],
    });
    expect(await value("[name=loginId]")).toBe(USERNAME);
    expect(await value("[name=newsletter]")).toBe("");
    await open(
      `${SITE}/formless-both`,
      `<div><input name="newsletter" type="email" placeholder="Email">
        <input name="loginId" placeholder="Your id"><input name="password" type="password"></div>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
      unsure: ["username"],
    });
    expect(await value("[name=loginId]")).toBe("");
    expect(await value("[name=newsletter]")).toBe("");
    await open(
      `${SITE}/formless-apart`,
      `<div><input type="email" name="newsletter"></div><div><input type="password" name="password"></div>`,
    );
    const apart = await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD });
    expect(apart.outcome === "filled" ? apart.filled : []).not.toContain("username");
    expect(await value("[name=newsletter]")).toBe("");
    // Nor does a newsletter box take it beside a formless login field the rules can't read.
    for (const passwords of [
      `<input type="password" placeholder="Password">`,
      `<input type="password" name="pw1"><input type="password" name="pw2">`,
    ]) {
      await open(
        `${SITE}/formless-unread`,
        `<div><input type="email" name="newsletter">
          <input type="text" name="login-box" placeholder="Email">${passwords}</div>`,
      );
      const result = await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD });
      expect(
        result.outcome === "filled" || result.outcome === "unsure" ? result.unsure : [],
        passwords,
      ).toContain("username");
      expect(await value("[name=newsletter]"), passwords).toBe("");
    }

    // In the password's form, the one text field is the username even when nothing names it.
    await open(
      `${SITE}/unnamed`,
      `<input name="search"><form><input name="x1"><input name="x2" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["username", "password"],
      unsure: [],
    });
    expect(await value("[name=x1]")).toBe(USERNAME);
    expect(await value("[name=search]")).toBe("");

    // A field named for something else is no username, even as the only text field there.
    for (const field of [
      `<input name="zipcode">`,
      `<input name="promotion_code">`,
      `<input name="invitation_code">`,
      `<input name="gift_card_code">`,
      `<input name="f" aria-label="Code promo">`,
      `<input name="reward_code">`,
      `<input name="tracking_code">`,
      `<input name="booking_code">`,
      `<input name="card_security_code">`,
      `<input name="cardCode">`,
      `<input name="f" aria-label="Card security code">`,
      `<input name="f" aria-label="Gift card PIN">`,
      `<label for="f">Voucher PIN</label><input id="f" name="f">`,
      `<label for="f">Gift card PIN</label><input id="f" name="gift_card_code">`,
      `<label for="f">Code d'invitation</label><input id="f" name="f">`,
      `<label for="f">Code de parrainage</label><input id="f" name="f">`,
      `<label for="f">Gutscheincode</label><input id="f" name="f">`,
      `<label for="f">Code <strong>postal</strong></label><input id="f" name="f">`,
      `<label for="f">Enter <strong>promo code</strong></label><input id="f" name="f">`,
      `<label for="f"><span class="material-icons">code</span> Promo code</label><input id="f" name="f">`,
      `<label for="f"><span class="material-icons">pin_drop</span> Address</label><input id="f" name="f">`,
      `<label for="f">C&oacute;digo de cliente</label><input id="f" name="f">`,
      `<label for="f">C&oacute;digo de descuento</label><input id="f" name="f">`,
      `<label for="f">C&oacute;digo de pa&iacute;s</label><input id="f" name="f">`,
      `<input name="f" autocomplete="postal-code">`,
      `<input name="code" autocomplete="postal-code">`,
      `<input name="securityCode" autocomplete="cc-csc">`,
      `<input name="postalCode" autocomplete="one-time-code">`,
      `<input name="cvv" autocomplete="one-time-code">`,
      `<input name="username" autocomplete="one-time-code">`,
      `<input name="phone_code" autocomplete="tel-country-code">`,
      `<input name="phone_code" type="tel" autocomplete="tel" placeholder="Enter verification code">`,
      `<input name="f" placeholder="Search">`,
    ]) {
      await open(`${SITE}/named-other`, `<form>${field}<input name="x2" type="password"></form>`);
      expect(
        await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
        field,
      ).toEqual({ outcome: "filled", filled: ["password"], unsure: [] });
      expect(await value("input:not([type=password])"), field).toBe("");
    }
    // A field marked for its own kind, with qualifiers or a section, still takes it.
    await open(
      `${SITE}/marked-kinds`,
      `<form><input name="phone" autocomplete="section-login mobile tel">
        <input name="p" type="password" autocomplete="section-login current-password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["username", "password"],
      unsure: [],
    });

    // A caption the rules can't read, in any language, could be for anything: no username there.
    for (const caption of [
      "Best&auml;tigungscode",
      "C&oacute;digo de verificaci&oacute;n",
      "Kennung",
    ]) {
      await open(
        `${SITE}/foreign`,
        `<form><label for="c">${caption}</label><input id="c" name="token">
          <input name="password" type="password"></form>`,
      );
      await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD });
      expect(await value("[name=token]"), caption).toBe("");
    }
    // A verification code is a code field in the languages "verif" covers; elsewhere, nothing.
    await open(
      `${SITE}/unknown-code`,
      `<form><label for="c">Best&auml;tigungscode</label><input id="c" name="token"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({ outcome: "noField" });
    for (const caption of ["C&oacute;digo de verificaci&oacute;n", "V&eacute;rification"]) {
      await open(
        `${SITE}/foreign-code`,
        `<form><label for="c">${caption}</label><input id="c" name="token"></form>`,
      );
      expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE }), caption).toEqual({
        outcome: "filled",
        filled: ["oneTimeCode"],
        unsure: [],
      });
    }

    // Two such fields in that form, and no name to choose by: neither gets it.
    await open(
      `${SITE}/two-unnamed`,
      `<form><input name="x1"><input name="x3"><input name="x2" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
      unsure: ["username"],
    });
    expect(await value("[name=x1]")).toBe("");
    expect(await value("[name=x3]")).toBe("");

    // Two password fields, or two code fields, are as unsure.
    await open(
      `${SITE}/two-passwords`,
      `<form><input name="a" type="password"><input name="b" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "unsure",
      unsure: ["password"],
    });
    expect(await value("[name=a]")).toBe("");
    expect(await value("[name=b]")).toBe("");
    await open(`${SITE}/two-codes`, `<input name="sms_code"><input name="email_code">`);
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "unsure",
      unsure: ["oneTimeCode"],
    });
    expect(await value("[name=sms_code]")).toBe("");
    expect(await value("[name=email_code]")).toBe("");

    // A field in a same-site frame that loads after the password field exists still counts.
    pages.set(`${SITE}/id-frame`, page(`<input name="frameId" autocomplete="username">`));
    await open(
      `${SITE}/framed-id`,
      `<iframe src="${SITE}/id-frame" style="width:400px;height:100px"></iframe>
        <div><input name="password" type="password"></div>`,
    );
    await tab.frame({ url: `${SITE}/id-frame` })!.waitForLoadState();
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["username", "password"],
      unsure: [],
    });
    expect(
      await tab
        .frame({ url: `${SITE}/id-frame` })!
        .locator("input")
        .inputValue(),
    ).toBe(USERNAME);

    // With no password to place it, a newsletter's email field fits as well as the account's.
    await open(
      `${SITE}/identifier-first`,
      `<header><input name="newsletter" type="email" placeholder="Email"></header>
        <form><input name="identifier"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME })).toEqual({
      outcome: "unsure",
      unsure: ["username"],
    });
    expect(await value("[name=identifier]")).toBe("");
    expect(await value("[name=newsletter]")).toBe("");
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
      unsure: [],
    });
    expect(await value("[name=real]")).toBe(PASSWORD);
    expect(await value("[name=trap]")).toBe("");
  });

  it("says a field took no value it refused, rather than that there was none", async () => {
    await open(
      `${SITE}/number-code`,
      `<form><input name="user" autocomplete="username"><input name="otp" type="number" autocomplete="one-time-code"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, oneTimeCode: "AB12CD" })).toEqual({
      outcome: "filled",
      filled: ["username"],
      unsure: [],
      refused: ["oneTimeCode"],
    });
    expect(await value("[name=otp]")).toBe("");
  });

  it("lets a placeholder that names no code leave a code caption alone", async () => {
    for (const placeholder of [
      "e.g. 123456",
      "Verify email",
      "Verify phone",
      "Verify your identity",
    ]) {
      await open(
        `${SITE}/example-placeholder`,
        `<form><label for="otp">Verification code</label><input id="otp" name="otp" placeholder="${placeholder}"></form>`,
      );
      expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE }), placeholder).toEqual({
        outcome: "filled",
        filled: ["oneTimeCode"],
        unsure: [],
      });
      expect(await value("[name=otp]"), placeholder).toBe(CODE);
    }
  });

  it("takes no username from another document or shadow tree than a formless password's", async () => {
    pages.set(
      `${SITE}/news-frame`,
      page(`<div><input type="email" name="newsletter" placeholder="Email"></div>`),
    );
    await open(
      `${SITE}/framed-news`,
      `<main><div><input type="password" name="password" placeholder="Password"></div>
        <iframe src="${SITE}/news-frame" style="width:400px;height:200px"></iframe></main>`,
    );
    await tab.frame({ url: `${SITE}/news-frame` })!.waitForLoadState();
    const framed = await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD });
    expect(framed.outcome === "filled" ? framed.filled : []).not.toContain("username");
    expect(await tab.frame({ url: `${SITE}/news-frame` })!.inputValue("[name=newsletter]")).toBe(
      "",
    );

    await open(
      `${SITE}/shadow-login`,
      `<div><input type="email" name="newsletter" placeholder="Email"></div>
        <div><template shadowrootmode="open"><input type="password" name="password" placeholder="Password"></template></div>`,
    );
    const shadowed = await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD });
    expect(shadowed.outcome === "filled" ? shadowed.filled : []).not.toContain("username");
    expect(await value("[name=newsletter]")).toBe("");
  });

  it("claims a code field only in words that all say a sign-in code", async () => {
    for (const field of [
      `<label for="c">Code de r&eacute;duction</label><input id="c" name="code">`,
      `<input name="code_reduction">`,
      `<label for="c">Code de suivi</label><input id="c" name="c">`,
      `<input name="offer_code">`,
      `<label for="c">Bestellcode</label><input id="c" name="c">`,
      `<input name="user_code">`,
      `<input name="account_pin">`,
      `<input name="userPinInput" placeholder="PIN">`,
      `<input id="code" name="code" aria-label="Offer code">`,
      `<input id="code" name="code" aria-label="Code de r&eacute;duction">`,
      `<input id="otp" name="otp" placeholder="Enter your offer code">`,
      `<label for="code">Offer</label><input id="code" name="code" placeholder="Enter code">`,
      `<label for="code">Security</label><input id="code" name="code" placeholder="Code">`,
      `<label for="code">Recovery</label><input id="code" name="code" placeholder="Enter code">`,
      `<input name="otp" aria-label="Offer" placeholder="code">`,
    ]) {
      await open(
        `${SITE}/unsaid-code`,
        `<form><input name="password" type="password">${field}</form>`,
      );
      expect(
        await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
        field,
      ).toEqual({ outcome: "filled", filled: ["password"], unsure: [] });
      expect(await value("input:not([type=password])"), field).toBe("");
    }
  });

  it("types a username on a page with no password only where no other text field could take it", async () => {
    await open(
      `${SITE}/newsletter`,
      `<form><label for="cid">Customer ID</label><input id="cid" name="customer_id"></form>
        <footer><form><input type="email" name="newsletter" placeholder="E-mail"></form></footer>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME })).toEqual({
      outcome: "unsure",
      unsure: ["username"],
    });
    expect(await value("[name=customer_id]")).toBe("");
    expect(await value("[name=newsletter]")).toBe("");
    // Nor beside a field only its placeholder speaks for, or one named for an account code.
    for (const field of [
      `<input name="uid" placeholder="Username">`,
      `<input name="cid" placeholder="Customer ID">`,
      `<label for="ec">Employee code</label><input id="ec" name="ec">`,
    ]) {
      await open(
        `${SITE}/newsletter-rival`,
        `<header><form><input type="email" name="newsletter" placeholder="Email"></form></header><form method="post">${field}</form>`,
      );
      expect(await fillLogin(cdp, SITE, { username: USERNAME }), field).toEqual({
        outcome: "unsure",
        unsure: ["username"],
      });
      expect(await value("[name=newsletter]"), field).toBe("");
    }
    // Nor beside a field nothing is said about at all.
    await open(
      `${SITE}/newsletter-bare`,
      `<form><input name="customer_id"></form><footer><input type="email" name="newsletter"></footer>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME })).toEqual({
      outcome: "unsure",
      unsure: ["username"],
    });
    expect(await value("[name=newsletter]")).toBe("");
  });

  it("takes the account's own password field in any language it knows the words of", async () => {
    for (const caption of [
      "Password",
      "Enter your password",
      "Mot de passe",
      "Passwort",
      "Contrase&ntilde;a",
      "Senha",
      "Has&#x142;o",
      "&#x41f;&#x430;&#x440;&#x43e;&#x43b;&#x44c;",
      "&#x30d1;&#x30b9;&#x30ef;&#x30fc;&#x30c9;",
      "&#xbe44;&#xbc00;&#xbc88;&#xd638;",
      "&#x5bc6;&#x7801;",
      "L&ouml;senord",
    ]) {
      await open(
        `${SITE}/known-words`,
        `<form><label for="p">${caption}</label><input id="p" name="pw" type="password"></form>`,
      );
      expect(await fillLogin(cdp, SITE, { password: PASSWORD }), caption).toEqual({
        outcome: "filled",
        filled: ["password"],
        unsure: [],
      });
    }
  });

  it("types no username outside the password fields' forms when no password is chosen", async () => {
    for (const form of [
      `<form><input type="password" name="pw1"><input type="password" name="pw2"></form>`,
      `<form><label for="pa">Password</label><input id="pa" type="password" name="pw">
        <label for="pb">Confirm password</label><input id="pb" type="password" name="pw2"></form>`,
      `<form><label for="pa">New password</label><input id="pa" type="password" name="pw">
        <label for="pb">Confirm password</label><input id="pb" type="password" name="pw2"></form>`,
    ]) {
      await open(
        `${SITE}/password-elsewhere`,
        `<header><form><input type="email" name="newsletter" placeholder="Email"></form></header>${form}`,
      );
      const result = await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD });
      expect(result.outcome === "filled" ? result.filled : [], form).toEqual([]);
      expect(await value("[name=newsletter]"), form).toBe("");
    }
    // With no forms at all, a header is another part of the page than the password's.
    for (const passwords of [
      `<input type="password" name="pw">`,
      `<input type="password" name="pw1"><input type="password" name="pw2">`,
    ]) {
      await open(
        `${SITE}/formless`,
        `<header><input type="email" name="newsletter" placeholder="Email"></header><main>${passwords}</main>`,
      );
      const result = await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD });
      expect(result.outcome === "filled" ? result.filled : [], passwords).not.toContain("username");
      expect(await value("[name=newsletter]"), passwords).toBe("");
    }
  });

  it("takes a field a page marks for the username even when it's named for a person's name", async () => {
    for (const name of ["name", "displayName", "fullName", "firstName", "lastName", "surname"]) {
      await open(
        `${SITE}/marked-name`,
        `<header><form><input type="email" name="newsletter" placeholder="Email"></form></header>
          <form><input name="${name}" autocomplete="username" placeholder="Username"></form>`,
      );
      expect(await fillLogin(cdp, SITE, { username: USERNAME }), name).toEqual({
        outcome: "filled",
        filled: ["username"],
        unsure: [],
      });
      expect(await value(`[name=${name}]`), name).toBe(USERNAME);
      expect(await value("[name=newsletter]"), name).toBe("");
    }
    // Captioned for an account beside an email field, it makes the username unsure.
    await open(
      `${SITE}/captioned-name`,
      `<header><form><input type="email" name="newsletter" placeholder="Email"></form></header>
        <form><label for="u">Username</label><input id="u" name="name"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME })).toEqual({
      outcome: "unsure",
      unsure: ["username"],
    });
    expect(await value("[name=newsletter]")).toBe("");
  });

  it("counts a field captioned for an account code as a username field, and a placeholder as none", async () => {
    await open(
      `${SITE}/two-accounts`,
      `<form><input type="email" name="email"><label for="ec">Employee code</label><input id="ec" name="ec">
        <input name="password" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
      unsure: ["username"],
    });
    expect(await value("[name=email]")).toBe("");
    expect(await value("[name=ec]")).toBe("");
  });

  it("takes as the username fallback no field named for a person's name or claimed for a code", async () => {
    for (const field of [
      `<input name="x" placeholder="Employee code">`,
      `<label for="site">Website</label><input id="site" name="user_website">`,
      `<input name="user_website">`,
      `<input name="fname">`,
      `<input name="fullName">`,
      `<input name="displayName">`,
      `<input name="name">`,
      `<input id="name">`,
      `<input name="middleName">`,
      `<input name="firstName">`,
      `<input name="surname">`,
      `<input name="employee_code" aria-label="Verification code">`,
    ]) {
      await open(
        `${SITE}/not-fallback`,
        `<form>${field}<input name="password" type="password"></form>`,
      );
      expect(
        await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
        field,
      ).toEqual({ outcome: "filled", filled: ["password"], unsure: [] });
      expect(await value("input:not([type=password])"), field).toBe("");
    }
  });

  it("leaves a sign-up form's new password alone", async () => {
    await open(
      `${SITE}/join`,
      `<form><input name="email" type="email"><input name="new" type="password" autocomplete="new-password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({ outcome: "noField" });
    expect(await value("[name=new]")).toBe("");

    // Named, captioned or placeholdered for a new password counts the same.
    for (const field of [
      `<input name="new_password" type="password" placeholder="Create a password">`,
      `<input name="pw" type="password" placeholder="Confirm password">`,
      `<label for="p">Choose a password</label><input id="p" name="pw" type="password">`,
      `<input name="new_pwd" type="password">`,
      `<input name="newPwd" type="password">`,
      `<input name="password_new" type="password">`,
      `<input name="passwordNew" type="password">`,
      `<input name="setPassword" type="password">`,
      `<input name="setpassword" type="password" placeholder="Password">`,
      `<input name="resetpassword" type="password">`,
      `<input name="passwordreset" type="password">`,
      `<input name="passwordset" type="password">`,
      `<label for="p">Nouveau mot de passe</label><input id="p" name="pw" type="password">`,
      `<label for="p">Nueva contrase&ntilde;a</label><input id="p" name="pw" type="password">`,
      `<label for="p">Neues Passwort</label><input id="p" name="pw" type="password">`,
      `<label for="p">Passwort setzen</label><input id="p" name="pw" type="password">`,
      `<label for="p">R&eacute;initialiser le mot de passe</label><input id="p" name="pw" type="password">`,
      `<label for="p">Reset password</label><input id="p" name="pw" type="password">`,
      `<label for="p"><span class="material-icons">lock</span> New password</label><input id="p" name="pw" type="password">`,
      `<label for="p">Select a password</label><input id="p" name="pw" type="password">`,
      `<label for="p">Select password</label><input id="p" name="pw" type="password">`,
      `<label for="p"><span class="icon-text">Choose a new</span> password</label><input id="p" name="pw" type="password">`,
      `<label for="p">Passwort festlegen</label><input id="p" name="pw" type="password">`,
      `<label for="p">D&eacute;finissez votre mot de passe</label><input id="p" name="pw" type="password">`,
      `<label for="p">Erstellen Sie Ihr Passwort</label><input id="p" name="pw" type="password">`,
      `<label for="p">W&auml;hlen Sie Ihr Passwort</label><input id="p" name="pw" type="password">`,
      `<label for="p">Crea tu contrase&ntilde;a</label><input id="p" name="pw" type="password">`,
      `<label for="p">Elige tu contrase&ntilde;a</label><input id="p" name="pw" type="password">`,
      `<label for="p">Scegli la tua password</label><input id="p" name="pw" type="password">`,
      `<label for="p">Crie sua senha</label><input id="p" name="pw" type="password">`,
      `<label for="p">Escolha uma senha</label><input id="p" name="pw" type="password">`,
      `<label for="p">Defina sua senha</label><input id="p" name="pw" type="password">`,
      `<label for="p">Establece tu contrase&ntilde;a</label><input id="p" name="pw" type="password">`,
      `<label for="p">Imposta la password</label><input id="p" name="pw" type="password">`,
      `<label for="p">Nowe has&#x142;o</label><input id="p" name="pw" type="password">`,
      `<label for="p">&#x41d;&#x43e;&#x432;&#x44b;&#x439; &#x43f;&#x430;&#x440;&#x43e;&#x43b;&#x44c;</label><input id="p" name="pw" type="password">`,
      `<label for="p">&#x65b0;&#x3057;&#x3044;&#x30d1;&#x30b9;&#x30ef;&#x30fc;&#x30c9;</label><input id="p" name="pw" type="password">`,
      `<label for="p">&#xc0c8; &#xbe44;&#xbc00;&#xbc88;&#xd638;</label><input id="p" name="pw" type="password">`,
      `<label for="p">Nytt l&ouml;senord</label><input id="p" name="pw" type="password">`,
      `<label for="p">&#x65b0;&#x5bc6;&#x7801;</label><input id="p" name="pw" type="password">`,
      `<label for="p">Cree una contrase&ntilde;a</label><input id="p" name="pw" type="password">`,
      `<label for="p">W&auml;hlen Sie ein Passwort</label><input id="p" name="pw" type="password">`,
      `<label for="p">Scegli una password</label><input id="p" name="pw" type="password">`,
      `<label for="p">D&eacute;finissez un mot de passe</label><input id="p" name="pw" type="password">`,
    ]) {
      await open(`${SITE}/join-named`, `<form><input name="email" type="email">${field}</form>`);
      expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD }), field).toEqual(
        {
          outcome: "filled",
          filled: ["username"],
          unsure: [],
        },
      );
      expect(await value("input[type=password]"), field).toBe("");
    }
    // Beside a new one, a confirm field in words the rules don't know isn't the account's either.
    for (const [fresh, confirm] of [
      ["Nuova password", "Conferma password"],
      ["Neues Passwort", "Passwort erneut eingeben"],
      ["Nouveau mot de passe", "R&eacute;p&eacute;tez le mot de passe"],
      ["Nova senha", "Repita a senha"],
    ]) {
      await open(
        `${SITE}/change-foreign`,
        `<form><label for="p1">${fresh}</label><input id="p1" name="p1" type="password">
          <label for="p2">${confirm}</label><input id="p2" name="p2" type="password"></form>`,
      );
      expect(await fillLogin(cdp, SITE, { password: PASSWORD }), confirm).toEqual({
        outcome: "noField",
      });
      expect(await value("[name=p1]"), confirm).toBe("");
      expect(await value("[name=p2]"), confirm).toBe("");
    }
    // A second password field in words that say nothing of new, or say verify, is as unsure.
    await open(
      `${SITE}/verify-pair`,
      `<form><label for="pw">Password</label><input id="pw" name="password" type="password">
        <label for="vpw">Verify password</label><input id="vpw" name="verify_password" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "unsure",
      unsure: ["password"],
    });
    expect(await value("[name=password]")).toBe("");
    expect(await value("[name=verify_password]")).toBe("");
    // Beside a new one, the password field named for the old one is the account's.
    await open(
      `${SITE}/change`,
      `<form><input name="old" type="password"><input name="new_password" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
      unsure: [],
    });
    expect(await value("[name=old]")).toBe(PASSWORD);
    expect(await value("[name=new_password]")).toBe("");
  });

  it("reads a caption as shown, whatever its markup", async () => {
    // An account named by a code is the username however its caption is marked up.
    for (const caption of ["Code <strong>client</strong>", "Code<br>client"]) {
      await open(
        `${SITE}/marked-up-account`,
        `<form><label for="u">${caption}</label><input id="u" name="code_client">
          <input name="password" type="password"></form>`,
      );
      expect(
        await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
        caption,
      ).toEqual({ outcome: "filled", filled: ["username", "password"], unsure: [] });
      expect(await value("[name=code_client]"), caption).toBe(USERNAME);
    }
    // An icon's ligature, hidden text and an SVG's title aren't part of the caption.
    for (const mark of [
      `<span class="material-icons">pin</span>`,
      `<span aria-hidden="true">pin</span>`,
      `<svg><title>pin</title></svg>`,
    ]) {
      await open(
        `${SITE}/hidden-mark`,
        `<form><label for="e">${mark} Email</label><input id="e" name="f">
          <label for="p">${mark} Password</label><input id="p" name="p" type="password"></form>`,
      );
      expect(
        await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
        mark,
      ).toEqual({ outcome: "filled", filled: ["username", "password"], unsure: [] });
      expect(await value("[name=f]"), mark).toBe(USERNAME);
      expect(await value("[name=p]"), mark).toBe(PASSWORD);
    }
    await open(
      `${SITE}/icon-user`,
      `<form><label for="u"><span class="material-icons">person_pin</span> Username</label>
        <input id="u" name="u"><input name="password" type="password"></form>`,
    );
    expect(
      await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
    ).toEqual({ outcome: "filled", filled: ["username", "password"], unsure: [] });
    expect(await value("[name=u]")).toBe(USERNAME);

    // The whole caption counts, nested text too: one that speaks of an account and a code
    // decides neither, so a field with no name of its own gets nothing.
    await open(
      `${SITE}/nested-aside`,
      `<form><label>Email or username <span>We'll send you a one-time code</span><input name="uname"></label>
        <input name="password" type="password"></form>`,
    );
    expect(
      await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
    ).toEqual({ outcome: "filled", filled: ["password"], unsure: [] });
    expect(await value("[name=uname]")).toBe("");
    // A caption whose code is in its markup is a code field's.
    await open(
      `${SITE}/strong-code`,
      `<form><label for="c">Email <strong>verification code</strong></label><input id="c" name="token"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: ["oneTimeCode"],
      unsure: [],
    });
    expect(await value("[name=token]")).toBe(CODE);
    await open(
      `${SITE}/nested-phone`,
      `<form><label>Mobile number <small>We'll text you a one-time code</small><input name="mobile" type="tel"></label>
        <input name="password" type="password"></form>`,
    );
    // A field named for the account is the account's, whatever its caption promises.
    expect(
      await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
    ).toEqual({ outcome: "filled", filled: ["username", "password"], unsure: [] });
    expect(await value("[name=mobile]")).toBe(USERNAME);

    // A mark before the words leaves them whole.
    await open(
      `${SITE}/marked-caption`,
      `<form><label for="t"><span aria-hidden="true">*</span> Verification code</label><input id="t" name="t"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: ["oneTimeCode"],
      unsure: [],
    });
    expect(await value("[name=t]")).toBe(CODE);

    // A caption laid out over several lines keeps its words.
    await open(
      `${SITE}/spaced`,
      `<form><label for="pass">Password</label><input id="pass" name="password" type="password">
        <label for="tok">
          Enter the code we sent to your email
        </label><input id="tok" name="token"></form>`,
    );
    expect(
      await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD, oneTimeCode: CODE }),
    ).toEqual({ outcome: "filled", filled: ["password", "oneTimeCode"], unsure: [] });
    expect(await value("[name=token]")).toBe(CODE);
    await open(
      `${SITE}/spaced-user`,
      `<form><label for="u">
          Email or username
        </label><input id="u" name="u"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME })).toEqual({
      outcome: "filled",
      filled: ["username"],
      unsure: [],
    });
    expect(await value("[name=u]")).toBe(USERNAME);

    // A field whose caption speaks of a code is no username.
    await open(
      `${SITE}/code-aside`,
      `<form><input name="password" type="password">
        <label>Enter the <b>code</b> we sent<input name="token"></label></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
      unsure: [],
    });
    expect(await value("[name=token]")).toBe("");
  });

  it("fills a one-time code, one character per box where the page splits it", async () => {
    await open(
      `${SITE}/otp`,
      `<input name="otp" inputmode="numeric" autocomplete="one-time-code">`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "filled",
      filled: ["oneTimeCode"],
      unsure: [],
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
      unsure: [],
    });
    const boxes = await Promise.all([...CODE].map((_, index) => value(`[name=d${index}]`)));
    expect(boxes.join("")).toBe(CODE);

    // Too few boxes, or a different field after them, gets no digit at all.
    const five = [0, 1, 2, 3, 4]
      .map((index) => `<input name="e${index}" maxlength="1" autocomplete="one-time-code">`)
      .join("");
    await open(
      `${SITE}/five`,
      `<form>${five}<input name="initial" maxlength="1" aria-label="Middle initial" style="width:30px"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({ outcome: "noField" });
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
      unsure: [],
    });
    const marked = await Promise.all([...CODE].map((_, index) => value(`[name=m${index}]`)));
    expect(marked.join("")).toBe(CODE);

    // Two rows of boxes are two groups, not one code.
    const row = (from: number) =>
      [from, from + 1, from + 2]
        .map((index) => `<input name="r${index}" maxlength="1" autocomplete="one-time-code">`)
        .join("");
    await open(`${SITE}/rows`, `<form><div>${row(0)}</div><div>${row(3)}</div></form>`);
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "unsure",
      unsure: ["oneTimeCode"],
    });
    expect(await value("[name=r0]")).toBe("");

    // A box beside the code's that's for something else isn't one of them, whether its caption
    // or its placeholder says so.
    for (const said of [`aria-label="Middle initial"`, `placeholder="Middle initial"`]) {
      await open(
        `${SITE}/initial`,
        `<form>${[0, 1, 2, 3, 4]
          .map((index) => `<input name="i${index}" maxlength="1" autocomplete="one-time-code">`)
          .join("")}<input name="initial" maxlength="1" ${said}></form>`,
      );
      expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE }), said).toEqual({
        outcome: "noField",
      });
      expect(await value("[name=initial]"), said).toBe("");
    }
    // Nor is one whose own name says anything but code words, or a short letter and a number.
    for (const name of ["middleInitial", "mi"]) {
      await open(
        `${SITE}/initial-named`,
        `<form>${[0, 1, 2, 3, 4]
          .map((index) => `<input name="i${index}" maxlength="1" autocomplete="one-time-code">`)
          .join("")}<input name="${name}" maxlength="1"></form>`,
      );
      expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE }), name).toEqual({
        outcome: "noField",
      });
      expect(await value(`[name=${name}]`), name).toBe("");
    }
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
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "unsure",
      unsure: ["oneTimeCode"],
    });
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
    expect(await fillLogin(cdp, SITE, { oneTimeCode: CODE })).toEqual({
      outcome: "unsure",
      unsure: ["oneTimeCode"],
    });
    expect(await value("[name=h0]")).toBe("");
    // Boxes captioned only by their place, or showing a digit or dot, still make one code.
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
        unsure: [],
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
      unsure: [],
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
      unsure: [],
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
      unsure: [],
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

  it("types nothing into a field when its focus makes the choice unsure", async () => {
    await open(
      `${SITE}/reveal`,
      `<form><input name="user" autocomplete="username"
          onfocus="document.querySelector('#other').style.display='block'">
        <input id="other" autocomplete="username" style="display:none">
        <input name="password" type="password"></form>`,
    );
    expect(await fillLogin(cdp, SITE, { username: USERNAME, password: PASSWORD })).toEqual({
      outcome: "filled",
      filled: ["password"],
      unsure: ["username"],
    });
    expect(await value("[name=user]")).toBe("");
    expect(await value("#other")).toBe("");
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
});
