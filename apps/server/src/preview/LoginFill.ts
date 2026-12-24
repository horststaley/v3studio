import type { CDPSession } from "playwright-core";

export type LoginFieldKind = "username" | "password" | "oneTimeCode";

export interface LoginValues {
  readonly username?: string;
  readonly password?: string;
  readonly oneTimeCode?: string;
}

/** What a sign-in fill did. It never carries a value. */
export type LoginFillResult =
  | { readonly outcome: "filled"; readonly filled: ReadonlyArray<LoginFieldKind> }
  | { readonly outcome: "noField" }
  | { readonly outcome: "siteChanged"; readonly origin: string }
  | { readonly outcome: "crossSiteFrame"; readonly origin: string }
  | { readonly outcome: "failed" };

/** A viewer's sign-in request answered: the page's site, a fill, or a refusal. */
export type LoginAnswer =
  | LoginFillResult
  | { readonly outcome: "site"; readonly origin: string | null }
  | { readonly outcome: "notInControl" };

const LOGIN_WORLD = "t3-preview-login";
const MAX_VALUE_LENGTH = 4_096;
const KINDS: ReadonlyArray<LoginFieldKind> = ["username", "password", "oneTimeCode"];

/**
 * Runs in an isolated world of the main frame, in one synchronous turn: the origin it checks is
 * the document's it types into, and no page script can run between the two.
 */
const FILL_LOGIN_SCRIPT = `function (expected, values) {
  if (
    (location.protocol !== "https:" && location.protocol !== "http:") ||
    location.origin !== expected
  ) {
    return { outcome: "siteChanged", origin: location.origin };
  }
  const inputs = [];
  const foreign = [];
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    if (rect.right + scrollX <= 0 || rect.bottom + scrollY <= 0) return false;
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
        foreign.push(origin === "null" ? "" : origin);
      }
    }
  };
  collect(document);
  const usable = (input) =>
    !input.disabled &&
    !input.readOnly &&
    input.tabIndex >= 0 &&
    input.getAttribute("aria-hidden") !== "true" &&
    visible(input);
  const tokens = (input) => (input.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/);
  const hint = (input) =>
    [input.name, input.id, input.getAttribute("aria-label"), input.placeholder]
      .join(" ")
      .toLowerCase();
  const textual = (input) => ["text", "email", "tel", "number"].includes(input.type);
  const codeHint = /one.?time|\\botp\\b|totp|2fa|two.?factor|mfa|verification|passcode|security.?code|auth(entication)?.?code|sms.?code/;
  const userHint = /user|login|e-?mail|account|identifier|phone/;
  const candidates = inputs.filter(usable);
  const isCode = (input) =>
    textual(input) && (tokens(input).includes("one-time-code") || codeHint.test(hint(input)));
  const passwords = candidates.filter(
    (input) => input.type === "password" && !tokens(input).includes("new-password"),
  );
  const password =
    passwords.find((input) => tokens(input).includes("current-password")) || passwords[0] || null;
  const code = candidates.find(isCode) || null;
  const usernames = candidates.filter(
    (input) =>
      textual(input) &&
      input.type !== "number" &&
      !isCode(input) &&
      (tokens(input).includes("username") ||
        tokens(input).includes("email") ||
        input.type === "email" ||
        userHint.test(hint(input))),
  );
  const before = (input) =>
    candidates.filter(
      (other) =>
        textual(other) &&
        other.type !== "number" &&
        !isCode(other) &&
        other.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
  const username = password
    ? usernames.find((input) => input.form === password.form) ||
      before(password).filter((input) => input.form === password.form).at(-1) ||
      null
    : usernames.find((input) => tokens(input).includes("username")) || usernames[0] || null;
  const fields = { username, password, oneTimeCode: code };
  const setValue = (input, value) => {
    const view = input.ownerDocument.defaultView;
    const setter = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value").set;
    input.focus();
    setter.call(input, value);
    input.dispatchEvent(new view.Event("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new view.Event("change", { bubbles: true }));
  };
  // Code boxes of one character each take one character apiece.
  const setCode = (input, value) => {
    if (input.maxLength !== 1 || value.length < 2) return setValue(input, value);
    const boxes = candidates.filter(
      (other) =>
        other.maxLength === 1 &&
        textual(other) &&
        (other === input || input.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
    if (boxes.length < value.length) return setValue(input, value);
    [...value].forEach((character, index) => setValue(boxes[index], character));
  };
  const filled = [];
  for (const kind of ["username", "password", "oneTimeCode"]) {
    const value = values[kind];
    const field = fields[kind];
    if (typeof value !== "string" || value === "" || !field) continue;
    if (kind === "oneTimeCode") setCode(field, value);
    else setValue(field, value);
    filled.push(kind);
  }
  if (filled.length > 0) return { outcome: "filled", filled };
  if (foreign.length > 0) return { outcome: "crossSiteFrame", origin: foreign[0] };
  return { outcome: "noField" };
}`;

const asResult = (value: unknown): LoginFillResult => {
  if (typeof value !== "object" || value === null) return { outcome: "failed" };
  const record = value as Record<string, unknown>;
  switch (record.outcome) {
    case "filled":
      return Array.isArray(record.filled)
        ? {
            outcome: "filled",
            filled: KINDS.filter((kind) => (record.filled as Array<unknown>).includes(kind)),
          }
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

const SITE_SCRIPT = `function () {
  return location.protocol === "https:" || location.protocol === "http:" ? location.origin : null;
}`;

const inMainWorld = async (cdp: CDPSession) => {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  // A navigation destroys this world, so a call into it cannot reach a newer document.
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: LOGIN_WORLD,
  });
  return executionContextId;
};

/** The main frame's origin as its document has it, ASCII; null unless it is http(s). */
export const readLoginSite = async (cdp: CDPSession): Promise<string | null> => {
  try {
    const { result } = await cdp.send("Runtime.callFunctionOn", {
      functionDeclaration: SITE_SCRIPT,
      executionContextId: await inMainWorld(cdp),
      returnByValue: true,
    });
    return loginOrigin(result.value);
  } catch {
    return null;
  }
};

/**
 * Types sign-in values into the main frame's login fields when its document is still on
 * `origin`, without submitting. Errors become `failed` and carry nothing on, since a CDP error
 * may quote the call that raised it.
 */
export const fillLogin = async (
  cdp: CDPSession,
  origin: string,
  values: LoginValues,
): Promise<LoginFillResult> => {
  try {
    const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
      functionDeclaration: FILL_LOGIN_SCRIPT,
      executionContextId: await inMainWorld(cdp),
      arguments: [{ value: origin }, { value: values }],
      returnByValue: true,
      userGesture: true,
    });
    return exceptionDetails ? { outcome: "failed" } : asResult(result.value);
  } catch {
    return { outcome: "failed" };
  }
};
