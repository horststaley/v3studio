// oxlint-disable effecttsgo/global-timers -- CDP calls run outside the Effect runtime.
import type { CDPSession } from "playwright-core";

import { SIGNED_IN_FIELDS, SNAPSHOT_WORLD } from "./ServerBrowserPage.ts";

// Field rule: a value goes only into a field the page names for it (a code, in words that all say
// one), or a username into the one text field in the password's form. Two fitting fields mean
// `unsure`; none, nothing typed. A wrong field is a bug; an empty one with a clear message is not,
// so judge new pages by that. The site check and what agents can see stay strict.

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
      /** Values whose field took them as other than they were (letters for a number field). */
      readonly refused?: ReadonlyArray<LoginFieldKind>;
    }
  | { readonly outcome: "unsure"; readonly unsure: ReadonlyArray<LoginFieldKind> }
  | { readonly outcome: "noField" }
  /** `typed`: the page left as it was being filled, after a value went in. */
  | { readonly outcome: "siteChanged"; readonly origin: string; readonly typed?: true }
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
 * checks is the document's it types into, since a navigation a handler starts can't land before
 * the turn ends. Once one starts, nothing more is typed.
 */
const FILL_LOGIN_SCRIPT = `function (expected, values) {
  const MARKS = ${JSON.stringify(SIGNED_IN_FIELDS)};
  // The document's own origin: a page sandboxed by its CSP keeps its address but is opaque,
  // and an opaque origin reads "null", which names no site.
  const http = location.protocol === "https:" || location.protocol === "http:";
  if (!http || self.origin === "null" || self.origin !== expected) {
    return { outcome: "siteChanged", origin: http && self.origin !== "null" ? self.origin : "" };
  }
  // A page handler can start a navigation as a field is focused or typed into: from then on
  // nothing more is typed, and the answer says whether the page is leaving the site.
  let leaving = null;
  let typedAny = false;
  // Whether the last value went to its field and the field refused it (letters for a number).
  let refusedNow = false;
  const watch = new AbortController();
  globalThis.navigation?.addEventListener(
    "navigate",
    (event) => {
      if (!event.destination.sameDocument) leaving = event.destination.url;
    },
    { signal: watch.signal },
  );
  addEventListener("beforeunload", () => (leaving ??= ""), { signal: watch.signal });
  const inputs = [];
  const foreign = [];
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    // Below the fold is fine, but off to either side or above the page is where honeypots go.
    // A field in a frame is measured against that frame's own viewport.
    const view = element.ownerDocument.defaultView;
    // A fixed field doesn't scroll into view: it must be on the screen as it is.
    let pinned = false;
    for (let at = element; at && !pinned; at = at.parentElement) {
      pinned = view.getComputedStyle(at).position === "fixed";
    }
    if (
      rect.right <= 0 ||
      rect.left >= view.innerWidth ||
      (pinned ? rect.bottom <= 0 || rect.top >= view.innerHeight : rect.bottom + view.scrollY <= 0)
    ) {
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
  // box marked for the code needn't be the first. A box on its own is a run of one. Each box is
  // a code box or one nothing is said of, and each sits within a box's width of the last.
  function boxRun(input) {
    if (input.maxLength !== 1) return [input];
    const size = input.getBoundingClientRect();
    const alike = (other) => {
      const rect = other.getBoundingClientRect();
      return (
        other.maxLength === 1 &&
        codeBox(other) &&
        other.form === input.form &&
        Math.abs(rect.top - size.top) <= 1 &&
        Math.abs(rect.width - size.width) <= 1 &&
        Math.abs(rect.height - size.height) <= 1
      );
    };
    // The gap between two boxes either way round, so a run laid out right to left is measured too.
    const near = (one, two) => {
      const a = one.getBoundingClientRect();
      const b = two.getBoundingClientRect();
      return Math.max(b.left - a.right, a.left - b.right) <= size.width;
    };
    let first = candidates.indexOf(input);
    while (first > 0 && alike(candidates[first - 1]) && near(candidates[first - 1], candidates[first])) {
      first -= 1;
    }
    const boxes = [];
    for (const other of candidates.slice(first)) {
      if (!alike(other) || (boxes.length > 0 && !near(boxes[boxes.length - 1], other))) break;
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
  const own = (input) =>
    [input.name, input.id].join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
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
      const inside = (element) => element && element !== node && node.contains(element);
      const hidden = text.parentElement?.closest('[aria-hidden="true"], svg, script, style');
      // An icon font's ligature is one word ("lock", "person_pin"); words in an icon class aren't.
      const icon = text.parentElement?.closest('[class*="icon" i]');
      if (inside(hidden) || (inside(icon) && !/\\s/.test(icon.textContent.trim()))) continue;
      words.push(text.data);
    }
    return words.join(" ");
  };
  const captioned = (input, withPlaceholder = true) =>
    [
      input.getAttribute("aria-label") || "",
      ...captionNodes(input).map(shownText),
      withPlaceholder ? input.placeholder : "",
    ]
      .join(" ")
      .toLowerCase();
  // All of that together; camel-case words read apart: "newPwd" reads "new pwd".
  const everything = (input) => own(input) + " " + captioned(input);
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
  // A name or caption claims a sign-in code only in words that say one, every word of it: "Code
  // de r\\u00e9duction", "Offer code" or "user_code" claims nothing, whatever kind of code it is.
  const codeTerm =
    /^(codes?|c[o\\u00f3]digo|otp|totp|pin|passcode|2fa|mfa)$/;
  const verifying = /^(verification|v\\u00e9rification|verificaci[o\\u00f3]n|verify)$/;
  const codeFiller =
    /^(\\d+|verification|v\\u00e9rification|verificaci[o\\u00f3]n|verify|onetime|one|time|two|factor|step|auth|authentication|authenticator|sms|text|e|email|mail|app|phone|mobile|device|login|sign|signin|in|access|enter|your|the|a|this|digit|digits|number|character|characters|input|field|here|we|sent|you|to|from|of|de|du|la|le|votre|el|su|tu)$/;
  const saysCode = (text) => {
    const words = text.split(/[^\\p{L}\\p{N}]+/u).filter(Boolean);
    // A verification word says a code too, unless an account word is beside it: "verification
    // digit" does, "verificationEmail" doesn't.
    const saying = words.some((word) => codeTerm.test(word)) ||
      (words.some((word) => verifying.test(word)) && !userHint.test(text));
    return saying && words.every((word) => codeTerm.test(word) || codeFiller.test(word));
  };
  // Fields for something else again, which no value here is for.
  const otherField =
    /zip|postal|promo|coupon|voucher|discount|gift|card|gutschein|einladung|geschenk|rabatt|cadeau|parrainage|cvv|cvc|referral|invit|reward|loyalty|tracking|order|booking|reservation|search|query|captcha|(?<!mail\\W{0,2})address|street|city|country|birth/;
  // A person's name is no login, though a page may still mark such a field for the username.
  const personName =
    /first.?name|last.?name|surname|full.?name|display.?name|nick.?name|given.?name|family.?name|your.?name|middle|initial|^\\s*name\\b/;
  // A name or caption claims an account in words that all say one, as with codes: "Email or
  // phone number" does, "user_website" or "Username, we'll text you a code" doesn't.
  const accountTerm =
    /^(user|username|userid|usuario|utilisateur|benutzer|benutzername|login|loginid|logon|signin|email|mail|correo|account|identifier|phone|mobile|cell|tel|telephone)$/;
  const accountFiller =
    /^(\\d+|[a-z]|id|your|the|enter|address|adresse|number|no|name|nom|or|and|of|here|sign|in|required|optional|de|du|votre|ihre|txt|input|field|form|electr[o\\u00f3]nico)$/;
  const wordsOf = (text) => text.split(/[^\\p{L}\\p{N}]+/u).filter(Boolean);
  const saysAccount = (text) => {
    const words = wordsOf(text);
    return words.some((word) => accountTerm.test(word)) &&
      words.every((word) => accountTerm.test(word) || accountFiller.test(word));
  };
  let candidates = inputs.filter(usable);
  const region = (input) =>
    input.closest(
      'header, footer, nav, aside, [role="banner"], [role="contentinfo"], [role="navigation"], [role="complementary"]',
    );
  // Formless fields go together in one region of one document or shadow tree, in one box
  // narrower than the page's body or main, unless the page marks the field for the username
  // (a login split across a same-site frame).
  const sharedBox = (a, b) => {
    const above = new Set();
    for (let at = a.parentElement; at; at = at.parentElement) above.add(at);
    for (let at = b.parentElement; at; at = at.parentElement) {
      // The page's body or main holds them together only side by side, not in boxes apart.
      if (above.has(at)) {
        return (
          !["BODY", "HTML", "MAIN"].includes(at.tagName) ||
          (a.parentElement === at && b.parentElement === at)
        );
      }
    }
    return false;
  };
  const together = (a, b) =>
    a.form === b.form &&
    (a.form !== null ||
      tokens(a).includes("username") ||
      (a.getRootNode() === b.getRootNode() && region(a) === region(b) && sharedBox(a, b)));
  // What each thing the page says of a field claims it for: its mark (autocomplete or type), its
  // own name, and its captions. A name or caption that speaks of both an account and a code
  // claims neither. A placeholder claims nothing, since it's often an example or a hint.
  const claims = (input) => {
    const name = own(input);
    const caption = captioned(input, false);
    // A name's code needs its caption, if it has one, to say a sign-in code too: "Offer" over a
    // field named code is an offer code. A placeholder vetoes only by naming a code in other
    // words ("Enter offer code"), not by a hint ("Verify email").
    const nameCode = saysCode(name);
    const captionCode = saysCode(caption);
    const placeholder = (input.placeholder || "").toLowerCase();
    const otherCode = /\\b(codes?|pin|otp|passcode)\\b/.test(placeholder) && !saysCode(placeholder);
    const code =
      tokens(input).includes("one-time-code") ||
      ((captionCode || (nameCode && !caption.trim())) && !otherCode);
    return {
      code,
      // Whether anything here speaks of a code at all, which keeps the field from the username.
      spoken: code || nameCode || captionCode,
      user:
        tokens(input).includes("username") ||
        tokens(input).includes("email") ||
        input.type === "email" ||
        saysAccount(name) ||
        (accountCodes.test(name) && !codeHint.test(name)) ||
        (accountCodes.test(caption) && !codeHint.test(caption)) ||
        saysAccount(caption),
    };
  };
  // Anything about the field, placeholder included, that says another kind of code or field.
  const forOther = (input) => otherCodes.test(everything(input)) || otherField.test(everything(input));
  // A code field: claimed for a code and not for an account, nor for anything else.
  const isCode = (input) => {
    if (!textual(input) || forOther(input)) return false;
    if (!markedOnlyFor(input, ["one-time-code"])) return false;
    const claim = claims(input);
    return claim.code && !claim.user;
  };
  // A box's own name says nothing but code words, a short letter and a number: "d0", "otp-1".
  const boxName = (input) =>
    own(input)
      .split(/[^\\p{L}\\p{N}]+/u)
      .filter(Boolean)
      .every(
        (word) =>
          codeTerm.test(word) ||
          codeFiller.test(word) ||
          /^(([a-z]{1,2}|codes?|otp|pin|digit|box|char|cell|input|field)?\\d+|codes?|otp|pin|digit|box|char|cell|input|field)$/.test(
            word,
          ),
      );
  // A code box needn't say so itself, as long as nothing says it's for anything else: its
  // caption and placeholder, if any, only count it ("Digit 2 of 6", "0", "\\u2022").
  const codeBox = (input) =>
    textual(input) &&
    (isCode(input) ||
      (input.maxLength === 1 &&
        boxName(input) &&
        !forOther(input) &&
        purposes(input).length === 0 &&
        !claims(input).user &&
        /^[^\\p{L}]*((digit|character|box|number|chiffre|ziffer|d[ií]gito)[^\\p{L}]*(of|de|sur|von)?[^\\p{L}]*)?$/u.test(
          captioned(input),
        )));
  // A username field: claimed for an account and not for a code, nor for anything else.
  const saysUser = (input) => {
    if (!textual(input) || input.type === "number" || otherField.test(everything(input))) return false;
    if (!markedOnlyFor(input, ["username", "email", "tel", "tel-national"])) return false;
    const claim = claims(input);
    return claim.user && !claim.spoken;
  };
  // One field, or unsure between several, or none.
  const only = (fits) => (fits.length === 1 ? fits[0] : fits.length > 1 ? UNSURE : null);
  // A password field for a new password or a one-time code isn't the account's, by any word of
  // its name, captions or placeholder; of the rest, one marked current-password, or else the only one.
  // "A password" is one being chosen, in any of these languages: "Select a password", "Cree una
  // contrase\\u00f1a"; the account's own is "your password" or just "password".
  const newPassword =
    /(^|[^a-z])(a|an|un|une|una|ein|eine|einen)\\s+(new\\s+)?(password|passwort|mot de passe|contrase\\u00f1a)|(^|[^a-z])(new|set|neu)|reset|(pass(word)?|pwd?)(new|set)|confirm|create|repeat|re-?type|re-?enter|choose|again|nouve(au|l)|nuev[oa]|nuov[oa]|nov[oa]\\b|r[eé]initialis|restablec|zur[uü]cksetz|setzen|wiederhol|repet|cr[eé]e[rz]|crear|elegir|choisi|select|pick|festleg|erstell|w[a\\u00e4]hl|scegli|eli[gj]|d[e\\u00e9]fini|(^|[^a-z])(crea|cree|crie)([^a-z]|$)/;
  // The account's password field is captioned, if at all, only in words that say so ("Enter your
  // password", "Mot de passe", "\\u30d1\\u30b9\\u30ef\\u30fc\\u30c9"): any other word, in any language, could be
  // choosing a new one ("Escolha uma senha", "Nowe has\\u0142o"), so that field gets nothing.
  const passwordWord =
    /^(password|passwort|kennwort|mot|de|passe|contrase\\u00f1a|contrasena|clave|senha|palavra|has\\u0142o|haslo|\\u043f\\u0430\\u0440\\u043e\\u043b\\u044c|\\u30d1\\u30b9\\u30ef\\u30fc\\u30c9|\\u5bc6\\u7801|\\u5bc6\\u78bc|\\ube44\\ubc00\\ubc88\\ud638|l\\u00f6senord|wachtwoord|parola|salasana|adgangskode|passord|heslo|jelsz\\u00f3|\\u015fifre|current|actual|actuelle|aktuelles|attuale|atual|your|enter|the|account|login|sign|in|votre|entrez|saisissez|saisir|ihr|geben|sie|eingeben|tu|su|introduce|introduzca|ingresa|ingrese|digite|insira|sua|seu|la|il|tua|inserisci|wpisz|podaj|\\u0432\\u0432\\u0435\\u0434\\u0438\\u0442\\u0435|\\u0432\\u0430\\u0448|show|hide|forgot|required)$/;
  const passwordCaption = (input) =>
    captioned(input)
      .split(/[^\\p{L}\\p{N}]+/u)
      .filter(Boolean)
      .every((word) => passwordWord.test(word));
  const accountPassword = (input) =>
    input.type === "password" &&
      markedOnlyFor(input, ["current-password", "password"]) &&
      passwordCaption(input) &&
      !newPassword.test(everything(input)) &&
      !otherCodes.test(everything(input)) &&
      !otherField.test(everything(input)) &&
      !codeWords.test(everything(input)) &&
      !codeHint.test(everything(input));
  // A sign-in form has one password field. Beside another (a sign-up or change form, in any
  // words), only one marked or named for the current password is the account's; else, unsure.
  const shared = (input) =>
    candidates.some((other) => other !== input && other.type === "password" && other.form === input.form);
  const theAccounts = (input) =>
    accountPassword(input) &&
    (!shared(input) ||
      tokens(input).includes("current-password") ||
      /current|(^|[^a-z])old/.test(everything(input)));
  const choose = () => {
    const passwords = candidates.filter(theAccounts);
    const current = passwords.filter((input) => tokens(input).includes("current-password"));
    const password =
      only(current.length > 0 ? current : passwords) ??
      (candidates.some((input) => accountPassword(input) && shared(input)) ? UNSURE : null);
    // The username: a field that says so, in the password's form when there is one, and one marked
    // username before one that only takes an email; or else the one text field in that form that
    // nothing is said about.
    const plain = (input) =>
      textual(input) &&
      input.type !== "number" &&
      !isCode(input) &&
      purposes(input).length === 0 &&
      !otherField.test(everything(input)) &&
      !personName.test(everything(input)) &&
      // Only a field with nothing said about it: a caption or placeholder the rules can't read,
      // in any language, could be for anything, and so could a name they can't ("fname").
      !claims(input).code &&
      !captioned(input).trim() &&
      wordsOf(own(input)).every(
        (word) => accountTerm.test(word) || accountFiller.test(word) || /^[a-z]{0,2}\\d*$/.test(word),
      );
    const form = password && password !== UNSURE ? password.form : null;
    // The username goes with the password: in its form, or with none, in the same part of the
    // page (not a header, footer, nav or aside the password isn't in). With password fields but
    // none chosen (unsure, or all for a new password), with any of them.
    const passwordFields = candidates.filter((input) => input.type === "password");
    const scope = passwordFields.length
      ? candidates.filter((input) =>
          (password && password !== UNSURE ? [password] : passwordFields).some((other) =>
            together(input, other),
          ),
        )
      : candidates;
    const said = scope.filter(saysUser);
    const marked = said.filter((input) => tokens(input).includes("username"));
    // With no password form to anchor it, a field that only says email or account is the username
    // when no other text field there could be: a newsletter box beside an unread "Customer ID".
    const rivals = form || marked.length
      ? []
      : scope.filter(
          (input) =>
            textual(input) &&
            input.type !== "number" &&
            !said.includes(input) &&
            !codeBox(input) &&
            (!forOther(input) || accountCodes.test(everything(input))),
        );
    const username = said.length
      ? rivals.length
        ? UNSURE
        : only(marked.length ? marked : said)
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
    return { username, password, oneTimeCode: code };
  };
  const fields = choose();
  // Focus runs the page's handlers, which can change, move, repurpose or add fields: the page is
  // read again and the whole choice made again just before a value goes in, and must be the same,
  // down to the same run of boxes. A choice turned unsure is kept to be reported so.
  let turned = null;
  const sameRun = (a, b) => a.length === b.length && a.every((box, index) => box === b[index]);
  const fits = (input, kind, run) => {
    if (!input.isConnected || leaving !== null) return false;
    inputs.length = 0;
    foreign.length = 0;
    collect(document);
    candidates = inputs.filter(usable);
    turned = choose()[kind];
    if (turned === null || turned === UNSURE) return false;
    return run ? sameRun(boxRun(turned), run) && run.includes(input) : turned === input;
  };
  // Weakly held, so a field the page drops takes its value with it.
  const marks = (globalThis[MARKS] ??= new Set());
  const setterOf = (input) =>
    Object.getOwnPropertyDescriptor(input.ownerDocument.defaultView.HTMLInputElement.prototype, "value")
      .set;
  const setValue = (input, value, kind, run) => {
    const view = input.ownerDocument.defaultView;
    const setter = setterOf(input);
    input.focus();
    if (!fits(input, kind, run)) return false;
    const previous = input.value;
    setter.call(input, value);
    // A number field drops what isn't a number, and any field drops a line break; that value
    // wasn't typed.
    if (input.value !== value) {
      setter.call(input, previous);
      refusedNow = true;
      return false;
    }
    typedAny = true;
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
    // A run the page changes midway, a box taken away or one added, keeps no part of the code.
    const undo = () => {
      for (const box of typed) {
        setterOf(box).call(box, "");
        box.dispatchEvent(new box.ownerDocument.defaultView.Event("input", { bubbles: true, composed: true }));
      }
      return false;
    };
    for (const [index, character] of characters.entries()) {
      if (!setValue(boxes[index], character, "oneTimeCode", boxes)) return undo();
      typed.push(boxes[index]);
    }
    return fits(boxes[0], "oneTimeCode", boxes) || undo();
  };
  const filled = [];
  const unsure = [];
  const refused = [];
  for (const kind of ["username", "password", "oneTimeCode"]) {
    const value = values[kind];
    const field = fields[kind];
    if (typeof value !== "string" || value === "" || !field) continue;
    if (field === UNSURE) {
      unsure.push(kind);
      continue;
    }
    turned = null;
    refusedNow = false;
    const done = kind === "oneTimeCode" ? setCode(field, value) : setValue(field, value, kind);
    if (done) filled.push(kind);
    else if (turned === UNSURE) unsure.push(kind);
    else if (refusedNow) refused.push(kind);
    if (leaving !== null) break;
  }
  watch.abort();
  if (leaving !== null) {
    let to = "";
    try {
      to = new URL(leaving).origin;
    } catch {}
    // Where it's going unknown, or still on the site: the values weren't all taken.
    if (to === "" || to === expected) return { outcome: "failed" };
    // A value already in the page when it left says so: not "nothing was typed".
    const origin = /^https?:/.test(to) ? to : "";
    return typedAny ? { outcome: "siteChanged", origin, typed: true } : { outcome: "siteChanged", origin };
  }
  if (filled.length > 0 || refused.length > 0) {
    return refused.length > 0
      ? { outcome: "filled", filled, unsure, refused }
      : { outcome: "filled", filled, unsure };
  }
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
    case "filled": {
      if (!Array.isArray(record.filled)) return { outcome: "failed" };
      const refused = kinds(record.refused);
      return refused.length > 0
        ? { outcome: "filled", filled: kinds(record.filled), unsure: kinds(record.unsure), refused }
        : { outcome: "filled", filled: kinds(record.filled), unsure: kinds(record.unsure) };
    }
    case "unsure":
      return Array.isArray(record.unsure)
        ? { outcome: "unsure", unsure: kinds(record.unsure) }
        : { outcome: "failed" };
    case "noField":
      return { outcome: "noField" };
    case "siteChanged":
      return typeof record.origin !== "string"
        ? { outcome: "failed" }
        : record.typed === true
          ? { outcome: "siteChanged", origin: record.origin, typed: true }
          : { outcome: "siteChanged", origin: record.origin };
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
