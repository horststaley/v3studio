// oxlint-disable effecttsgo/global-timers -- CDP calls run outside the Effect runtime.
import type { CDPSession } from "playwright-core";

import { SIGNED_IN_FIELDS, SNAPSHOT_WORLD } from "./ServerBrowserPage.ts";

// Field rule: a value goes only into a field the page names for it, or a username into the one
// text field in the password's form. Two fitting fields mean `unsure`; none means nothing typed.
// A wrong field is a bug; an empty field with a clear message is not, so judge new pages by that.
// The site check and what agents can see stay strict.

export type LoginFieldKind = "username" | "password" | "oneTimeCode";

export interface LoginValues {
  readonly username?: string;
  readonly password?: string;
  readonly oneTimeCode?: string;
}

/**
 * What a sign-in fill did. It never carries a value. `unsure` names the values left untyped
 * because more than one field could take them.
 */
export type LoginFillResult =
  | {
      readonly outcome: "filled";
      readonly filled: ReadonlyArray<LoginFieldKind>;
      readonly unsure: ReadonlyArray<LoginFieldKind>;
    }
  | { readonly outcome: "unsure"; readonly unsure: ReadonlyArray<LoginFieldKind> }
  | { readonly outcome: "noField" }
  | { readonly outcome: "siteChanged"; readonly origin: string }
  | { readonly outcome: "crossSiteFrame"; readonly origin: string }
  | { readonly outcome: "failed" };

/** A viewer's sign-in request answered: the page's site, a fill, or a refusal. */
export type LoginAnswer =
  | LoginFillResult
  | { readonly outcome: "site"; readonly origin: string | null }
  | { readonly outcome: "notInControl" };

const MAX_VALUE_LENGTH = 4_096;
const KINDS: ReadonlyArray<LoginFieldKind> = ["username", "password", "oneTimeCode"];

/**
 * Runs in the snapshot's isolated world of the main frame, in one synchronous turn: the origin it
 * checks is the document's it types into, since focus handlers can't move it to another site.
 */
const FILL_LOGIN_SCRIPT = `function (expected, values) {
  const MARKS = ${JSON.stringify(SIGNED_IN_FIELDS)};
  // The document's own origin: a page sandboxed by its CSP keeps its address but is opaque,
  // and an opaque origin reads "null", which names no site.
  const http = location.protocol === "https:" || location.protocol === "http:";
  if (!http || self.origin === "null" || self.origin !== expected) {
    return { outcome: "siteChanged", origin: http && self.origin !== "null" ? self.origin : "" };
  }
  const inputs = [];
  const foreign = [];
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    // Below the fold is fine, but off to either side or above the page is where honeypots go.
    // A field in a frame is measured against that frame's own viewport.
    const view = element.ownerDocument.defaultView;
    if (rect.right <= 0 || rect.left >= view.innerWidth || rect.bottom + view.scrollY <= 0) {
      return false;
    }
    return element.checkVisibility
      ? element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      : true;
  };
  const collect = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) collect(element.shadowRoot);
      if (element.tagName === "INPUT") inputs.push(element);
      else if ((element.tagName === "IFRAME" || element.tagName === "FRAME") && visible(element)) {
        let inner = null;
        try {
          inner = element.contentDocument;
        } catch {}
        if (inner && inner.defaultView && inner.defaultView.origin === expected) {
          collect(inner);
          continue;
        }
        const rect = element.getBoundingClientRect();
        // Small frames are trackers, ads and captchas rather than a login form.
        if (rect.width < 150 || rect.height < 40) continue;
        let origin = "";
        try {
          origin = new URL(element.src, location.href).origin;
        } catch {}
        // A sandboxed frame from the pinned site, or one sent elsewhere, has no origin to name.
        foreign.push(origin === "null" || origin === expected ? "" : origin);
      }
    }
  };
  collect(document);
  // closest() stops at a shadow root and at a frame's document, so this climbs through each
  // shadow host and same-site frame element as well.
  const hiddenAbove = (node) => {
    for (let at = node; at; ) {
      if (at.closest('[aria-hidden="true"], [inert]')) return true;
      const root = at.getRootNode();
      at = root.host || (root.defaultView && root.defaultView.frameElement) || null;
    }
    return false;
  };
  // An indent in pixels is judged against the field's width; one in percent or computed some
  // other way (calc) depends on a containing block the page can move, so it counts as pushed out.
  const indentOf = (input) => {
    const indent = getComputedStyle(input).textIndent;
    if (/^-?[\\d.]+px$/.test(indent)) return parseFloat(indent);
    return /^-?0+(\\.0+)?%$/.test(indent) ? 0 : Infinity;
  };
  const usable = (input) =>
    !input.matches(":disabled") &&
    !input.readOnly &&
    input.tabIndex >= 0 &&
    !hiddenAbove(input) &&
    // Text pushed past the field's own width, either way, is a honeypot's.
    Math.abs(indentOf(input)) < input.getBoundingClientRect().width &&
    visible(input);
  // The run of alike single-character boxes a box belongs to, reaching back as well as on: the
  // box marked for the code needn't be the first. A box on its own is a run of one.
  function boxRun(input) {
    if (input.maxLength !== 1) return [input];
    const size = input.getBoundingClientRect();
    const alike = (other) => {
      const rect = other.getBoundingClientRect();
      return (
        other.maxLength === 1 &&
        textual(other) &&
        other.form === input.form &&
        Math.abs(rect.top - size.top) <= 1 &&
        Math.abs(rect.width - size.width) <= 1 &&
        Math.abs(rect.height - size.height) <= 1
      );
    };
    let first = candidates.indexOf(input);
    while (first > 0 && alike(candidates[first - 1])) first -= 1;
    const boxes = [];
    for (const other of candidates.slice(first)) {
      if (!alike(other)) break;
      boxes.push(other);
    }
    return boxes;
  }
  // The field rule at the top of this file: named fields only, and "unsure" between two.
  const UNSURE = "unsure";
  const tokens = (input) => (input.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/);
  // The purpose an autocomplete value names, if any; a field marked for one is only ever that.
  const qualifiers = ["", "on", "off", "shipping", "billing", "home", "work", "mobile", "fax", "pager", "webauthn"];
  const purposes = (input) =>
    tokens(input).filter((token) => !qualifiers.includes(token) && !token.startsWith("section-"));
  const markedOnlyFor = (input, allowed) =>
    purposes(input).every((token) => allowed.includes(token));
  // What names the field: its own name and id first, then the whole of its captions (aria-label,
  // <label>s and aria-labelledby) and placeholder, read as shown: icons and hidden text left out,
  // and each element's text a word apart, so "Code<br>client" reads "code client".
  const own = (input) => [input.name, input.id].join(" ").toLowerCase();
  const captionNodes = (input) => {
    const ids = (input.getAttribute("aria-labelledby") || "").split(/\\s+/).filter(Boolean);
    const root = input.getRootNode();
    return [
      ...(input.labels || []),
      ...ids.map((id) => (root.getElementById ? root.getElementById(id) : null)),
    ].filter(Boolean);
  };
  const shownText = (node) => {
    const words = [];
    const walker = node.ownerDocument.createTreeWalker(node, 4);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const hidden = text.parentElement?.closest(
        '[aria-hidden="true"], svg, script, style, [class*="icon" i]',
      );
      if (hidden && hidden !== node && node.contains(hidden)) continue;
      words.push(text.data);
    }
    return words.join(" ");
  };
  const captioned = (input) =>
    [input.getAttribute("aria-label") || "", ...captionNodes(input).map(shownText), input.placeholder]
      .join(" ")
      .toLowerCase();
  // All of that with the field's name and id, their joined words apart: "newPwd" reads "new pwd".
  const everything = (input) =>
    [input.name, input.id].join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase() +
    " " +
    captioned(input);
  const textual = (input) => ["text", "email", "tel", "number"].includes(input.type);
  // Names join words with "_" or camel case, so words count inside one: "email_otp",
  // "phoneCode" and "account_pin" all say code. In prose, a code word is a whole word.
  const codeWords = /code|otp|pin(?![a-z])/;
  const codeHint =
    /one.?time|otp|2fa|two.?factor|mfa|v[eé]rif|passcode/;
  const proseCode = new RegExp("\\\\b(codes?|otp|pin|passcode)\\\\b|" + codeHint.source);
  const userHint = /user|login|e-?mail|account|identifier|phone|mobile|cell/;
  // Codes that aren't for signing in, and some logins name the account itself a code: an
  // employee or customer code is no OTP.
  const accountCodes =
    /(customer|client|dealer|agent|employee|staff|student|member|partner|vendor|company|branch|corporate).?code|code.{0,4}(client|agent|employ|adh[eé]rent)/;
  const otherCodes =
    /(zip|post(al)?|area|promo(tion(al)?)?|coupon|voucher|discount|gift|reward|loyalty|tracking|order|booking|reservation|bar|invit(e|ation)|referral|customer|client|dealer|agent|employee|staff|student|member|partner|vendor|company|branch|corporate|gutschein|einladung|geschenk|rabatt|aktion|cadeau|parrainage).?code|(country|region|gift|redeem|redemption|card).{0,20}code|cvv|cvc|code.{0,4}(postal|client|agent|employ|adh[eé]rent|promo|cadeau|parrainage|invitation)|(gift|voucher|card|prepaid|sim|cadeau|gutschein).{0,20}pin/;
  const namesCode = (text) => codeWords.test(text) && !otherCodes.test(text);
  // Fields for something else again, which no value here is for.
  const otherField =
    /zip|postal|promo|coupon|voucher|discount|gift|card|gutschein|einladung|geschenk|rabatt|cadeau|parrainage|cvv|cvc|referral|invit|reward|loyalty|tracking|order|booking|reservation|search|query|captcha|(?<!mail\\W{0,2})address|street|city|country|birth|first.?name|last.?name|surname/;
  // A caption's account words, leaving out those that only say where a code goes:
  // "Email verification code", "the code we sent to your phone".
  const accountWords = (text) =>
    userHint.test(
      text.replace(
        /(e-?mail|sms|phone|text|app)\\W{0,3}((verification|one.?time|security|login|sign.?in)\\W{0,3})?(code|pin|otp|passcode)|to\\W+your\\W+(e-?mail|phone|mobile|device)/g,
        " ",
      ),
    );
  const candidates = inputs.filter(usable);
  // A code field says so: marked one-time-code, or its own name says code, or, when its name
  // says nothing of an account, a caption says code and nothing of an account. Anything about
  // it that says another kind of code or field rules it out.
  const isCode = (input) => {
    // A field the page says two contrary things of (marked for a code, but typed email or named
    // for another kind of code) is neither.
    if (!textual(input) || input.type === "email") return false;
    const all = everything(input);
    if (otherCodes.test(all) || otherField.test(all)) return false;
    const name = own(input);
    if (tokens(input).includes("one-time-code")) return !userHint.test(name) || namesCode(name);
    if (purposes(input).length > 0) return false;
    if (namesCode(name) || (codeHint.test(name) && !userHint.test(name))) return true;
    const caption = captioned(input);
    return !userHint.test(name) && !accountWords(caption) && proseCode.test(caption);
  };
  // A username field says so: marked, typed email, its own name, or a caption that says nothing
  // of a code or of anything else.
  const saysUser = (input) =>
    textual(input) &&
    input.type !== "number" &&
    !isCode(input) &&
    markedOnlyFor(input, ["username", "email", "tel", "tel-national"]) &&
    (tokens(input).includes("username") ||
      tokens(input).includes("email") ||
      input.type === "email" ||
      // A name that says code is no username's, unless the code names the account.
      (userHint.test(own(input)) &&
        (!codeWords.test(own(input)) || accountCodes.test(own(input))) &&
        !codeHint.test(own(input))) ||
      (userHint.test(captioned(input)) &&
        !proseCode.test(captioned(input)) &&
        !otherField.test(everything(input))));
  // One field, or unsure between several, or none.
  const only = (fits) => (fits.length === 1 ? fits[0] : fits.length > 1 ? UNSURE : null);
  // A password field for a new password or a one-time code isn't the account's, by any word of
  // its name, captions or placeholder; of the rest, one marked current-password, or else the only one.
  const newPassword =
    /(^|[^a-z])(new|set|neu)|reset|(pass(word)?|pwd?)(new|set)|confirm|create|repeat|re-?type|re-?enter|choose|again|nouve(au|l)|nuev[oa]|nuov[oa]|nov[oa]\\b|r[eé]initialis|restablec|zur[uü]cksetz|setzen|wiederhol|repet|cr[eé]e[rz]|crear|elegir|choisi/;
  const passwords = candidates.filter(
    (input) =>
      input.type === "password" &&
      markedOnlyFor(input, ["current-password", "password"]) &&
      !newPassword.test(everything(input)) &&
      !otherCodes.test(everything(input)) &&
      !otherField.test(everything(input)) &&
      !codeWords.test(everything(input)) &&
      !codeHint.test(everything(input)),
  );
  const current = passwords.filter((input) => tokens(input).includes("current-password"));
  // Beside a new-password field (a sign-up or change form), only a field marked or named for the
  // current password is the account's: a confirm field in words the rules don't know isn't.
  const changing = candidates.some(
    (input) =>
      input.type === "password" &&
      (tokens(input).includes("new-password") || newPassword.test(everything(input))),
  );
  const named = passwords.filter((input) => /current|(^|[^a-z])old/.test(everything(input)));
  const password = only(current.length > 0 ? current : changing ? named : passwords);
  // The username: a field that says so, in the password's form when there is one, and one marked
  // username before one that only takes an email; or else the one text field in that form that
  // nothing is said about.
  const plain = (input) =>
    textual(input) &&
    input.type !== "number" &&
    !isCode(input) &&
    purposes(input).length === 0 &&
    !otherField.test(everything(input)) &&
    // Only a field with nothing said about it, or one named for an account code: a caption the
    // rules can't read, in any language, could be for anything.
    (accountCodes.test(everything(input)) ||
      (!captioned(input).trim() && !codeWords.test(own(input)) && !codeHint.test(own(input))));
  const form = password && password !== UNSURE ? password.form : null;
  const scope = form ? candidates.filter((input) => input.form === form) : candidates;
  const said = scope.filter(saysUser);
  const marked = said.filter((input) => tokens(input).includes("username"));
  const username = said.length
    ? only(marked.length ? marked : said)
    : form
      ? only(scope.filter(plain))
      : null;
  // The code: one field, or one run of single-character boxes; one marked one-time-code first.
  const codes = candidates.filter(isCode);
  const markedCodes = codes.filter((input) => tokens(input).includes("one-time-code"));
  const codePool = markedCodes.length ? markedCodes : codes;
  const run = codePool.length ? boxRun(codePool[0]) : [];
  const code = !codePool.length
    ? null
    : codePool.every((input) => input === codePool[0] || run.includes(input))
      ? codePool[0]
      : UNSURE;
  const fields = { username, password, oneTimeCode: code };
  // Focus runs the page's handlers, which can change or move a field: what was chosen is checked
  // again just before its value goes in, so a password never lands in a field that shows text.
  const fits = (input, kind) =>
    input.isConnected &&
    usable(input) &&
    (kind === "password"
      ? input.type === "password"
      : textual(input) && (kind !== "username" || input.type !== "number"));
  // Weakly held, so a field the page drops takes its value with it.
  const marks = (globalThis[MARKS] ??= new Set());
  const setterOf = (input) =>
    Object.getOwnPropertyDescriptor(input.ownerDocument.defaultView.HTMLInputElement.prototype, "value")
      .set;
  const setValue = (input, value, kind) => {
    const view = input.ownerDocument.defaultView;
    const setter = setterOf(input);
    input.focus();
    if (!fits(input, kind)) return false;
    const previous = input.value;
    setter.call(input, value);
    // A number field drops what isn't a number; that value wasn't typed.
    if (input.value !== value) {
      setter.call(input, previous);
      return false;
    }
    // The agent's snapshot reads this world's marks and hides what was filled.
    marks.add(new WeakRef(input));
    input.dispatchEvent(new view.Event("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new view.Event("change", { bubbles: true }));
    return true;
  };
  // Code boxes of one character each take one character apiece: a run of alike boxes in a row,
  // one per character, or none of them.
  const setCode = (input, value) => {
    if (input.maxLength !== 1 || value.length < 2) return setValue(input, value, "oneTimeCode");
    const boxes = boxRun(input);
    const characters = [...value];
    if (boxes.length !== characters.length) return false;
    const typed = [];
    for (const [index, character] of characters.entries()) {
      if (setValue(boxes[index], character, "oneTimeCode")) {
        typed.push(boxes[index]);
        continue;
      }
      // A box the page took away midway leaves no part of the code behind.
      for (const box of typed) {
        setterOf(box).call(box, "");
        box.dispatchEvent(new box.ownerDocument.defaultView.Event("input", { bubbles: true, composed: true }));
      }
      return false;
    }
    return true;
  };
  const filled = [];
  const unsure = [];
  for (const kind of ["username", "password", "oneTimeCode"]) {
    const value = values[kind];
    const field = fields[kind];
    if (typeof value !== "string" || value === "" || !field) continue;
    if (field === UNSURE) {
      unsure.push(kind);
      continue;
    }
    const done = kind === "oneTimeCode" ? setCode(field, value) : setValue(field, value, kind);
    if (done) filled.push(kind);
  }
  if (filled.length > 0) return { outcome: "filled", filled, unsure };
  if (unsure.length > 0) return { outcome: "unsure", unsure };
  if (foreign.length > 0) return { outcome: "crossSiteFrame", origin: foreign[0] };
  return { outcome: "noField" };
}`;

const asResult = (value: unknown): LoginFillResult => {
  if (typeof value !== "object" || value === null) return { outcome: "failed" };
  const record = value as Record<string, unknown>;
  const kinds = (list: unknown) =>
    Array.isArray(list) ? KINDS.filter((kind) => list.includes(kind)) : [];
  switch (record.outcome) {
    case "filled":
      return Array.isArray(record.filled)
        ? { outcome: "filled", filled: kinds(record.filled), unsure: kinds(record.unsure) }
        : { outcome: "failed" };
    case "unsure":
      return Array.isArray(record.unsure)
        ? { outcome: "unsure", unsure: kinds(record.unsure) }
        : { outcome: "failed" };
    case "noField":
      return { outcome: "noField" };
    case "siteChanged":
    case "crossSiteFrame":
      return typeof record.origin === "string"
        ? { outcome: record.outcome, origin: record.origin }
        : { outcome: "failed" };
    default:
      return { outcome: "failed" };
  }
};

/** Only an http(s) origin can be pinned; `URL` gives an IDN host as punycode. */
export const loginOrigin = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === value
      ? url.origin
      : null;
  } catch {
    return null;
  }
};

export const loginValues = (message: Record<string, unknown>): LoginValues | null => {
  const values: Partial<Record<LoginFieldKind, string>> = {};
  for (const kind of KINDS) {
    const value = message[kind];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > MAX_VALUE_LENGTH) return null;
    if (value !== "") values[kind] = value;
  }
  return Object.keys(values).length > 0 ? values : null;
};

// The document's own origin, so a page its CSP sandboxes reads as the opaque page it is.
const SITE_SCRIPT = `function () {
  const http = location.protocol === "https:" || location.protocol === "http:";
  return http && self.origin !== "null" ? self.origin : null;
}`;

// A renderer stuck in a page script answers nothing; the tab's control queue must not wait on it.
const ANSWER_MS = 3_000;

/** The call's answer, or undefined once ANSWER_MS has passed. */
const within = <A>(promise: Promise<A>): Promise<A | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ANSWER_MS);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const inMainWorld = async (cdp: CDPSession) => {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  // A navigation destroys this world, so a call into it cannot reach a newer document.
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: SNAPSHOT_WORLD,
  });
  return executionContextId;
};

/** The main frame's origin as its document has it, ASCII and null unless it is http(s). */
const siteOf = async (cdp: CDPSession): Promise<{ readonly origin: string | null } | undefined> => {
  try {
    const executionContextId = await within(inMainWorld(cdp));
    if (executionContextId === undefined) return undefined;
    const answer = await within(
      cdp.send("Runtime.callFunctionOn", {
        functionDeclaration: SITE_SCRIPT,
        executionContextId,
        returnByValue: true,
      }),
    );
    if (answer === undefined || answer.exceptionDetails) return undefined;
    return { origin: loginOrigin(answer.result.value) };
  } catch {
    return undefined;
  }
};

/** The page's site for the sheet to pin, or failed when the browser didn't answer. */
export const readLoginSite = async (
  cdp: CDPSession,
): Promise<
  { readonly outcome: "site"; readonly origin: string | null } | { readonly outcome: "failed" }
> => {
  const site = await siteOf(cdp);
  return site ? { outcome: "site", origin: site.origin } : { outcome: "failed" };
};

/**
 * Types sign-in values into the main frame's login fields when its document is still on
 * `origin`, without submitting. Errors become `failed` and carry nothing on, since a CDP error
 * may quote the call that raised it; one that came of the page leaving the site says so.
 */
export const fillLogin = async (
  cdp: CDPSession,
  origin: string,
  values: LoginValues,
): Promise<LoginFillResult> => {
  let silent = false;
  const result = await (async (): Promise<LoginFillResult> => {
    try {
      // A renderer that doesn't answer gets no fill. One that stops answering once the call has
      // gone may run it later, behind the same site check.
      const executionContextId = await within(inMainWorld(cdp));
      silent = executionContextId === undefined;
      if (executionContextId === undefined) return { outcome: "failed" };
      const answer = await within(
        cdp.send("Runtime.callFunctionOn", {
          functionDeclaration: FILL_LOGIN_SCRIPT,
          executionContextId,
          arguments: [{ value: origin }, { value: values }],
          returnByValue: true,
          userGesture: true,
        }),
      );
      silent = answer === undefined;
      if (answer === undefined || answer.exceptionDetails) return { outcome: "failed" };
      return asResult(answer.result.value);
    } catch {
      return { outcome: "failed" };
    }
  })();
  if (result.outcome !== "failed" || silent) return result;
  // A navigation destroys the world mid-call; the page's site now tells whether it left.
  const now = await siteOf(cdp);
  return now && now.origin !== origin
    ? { outcome: "siteChanged", origin: now.origin ?? "" }
    : result;
};
