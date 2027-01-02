// oxlint-disable effecttsgo/global-timers -- CDP calls run outside the Effect runtime.
import type { CDPSession } from "playwright-core";

import { SIGNED_IN_FIELDS, SNAPSHOT_WORLD } from "./ServerBrowserPage.ts";

// The owner's rule: Fill types a value only into a field the page clearly marks for it
// (autocomplete, a lone email field in the password's form, the one password field). A stored
// login an agent asked for also goes into a new-password field and its marked repeat. Anything
// else waits for the person's tap: no names, captions or word lists choose a field.

export type LoginFieldKind = "username" | "password" | "oneTimeCode";

export interface LoginValues {
  readonly username?: string;
  readonly password?: string;
  readonly oneTimeCode?: string;
}

/**
 * What a sign-in fill did. It never carries a value. A value sent but neither filled nor
 * refused had no clearly marked field, so the person taps its field instead.
 */
export type LoginFillResult =
  | {
      readonly outcome: "filled";
      readonly filled: ReadonlyArray<LoginFieldKind>;
      /** Values whose field took them as other than they were (letters for a number field). */
      readonly refused?: ReadonlyArray<LoginFieldKind>;
    }
  | { readonly outcome: "noField" }
  /** `typed`: the page left as it was being filled, after a value went in. */
  | { readonly outcome: "siteChanged"; readonly origin: string; readonly typed?: true }
  | { readonly outcome: "crossSiteFrame"; readonly origin: string }
  | { readonly outcome: "failed" };

/** The kind of field a tapped value went into, which the phone names so a wrong tap shows. */
export type LoginPlacedField = "password" | "email" | "tel" | "number" | "text" | "boxes";

/** What placing one value at a tap did. It never carries the value. */
export type LoginPlaceResult =
  | { readonly outcome: "placed"; readonly kind: LoginFieldKind; readonly field: LoginPlacedField }
  /** Nothing under the tap takes typing: tap the field itself. */
  | { readonly outcome: "notField" }
  /**
   * The field is the wrong kind: `notPassword` for a password tapped on another field,
   * `newPassword` for one marked for a new password, `password` for another value tapped on a
   * password field.
   */
  | { readonly outcome: "wrongField"; readonly field: "notPassword" | "newPassword" | "password" }
  /** The page changed since the frame the tap was on: tap again. */
  | { readonly outcome: "moved" }
  /** The field didn't take the value as it was. */
  | { readonly outcome: "refused" }
  | { readonly outcome: "siteChanged"; readonly origin: string; readonly typed?: true }
  | { readonly outcome: "crossSiteFrame"; readonly origin: string }
  | { readonly outcome: "failed" };

/** A viewer's sign-in request answered: the page's site, a fill, a placement, or a refusal. */
export type LoginAnswer =
  | LoginFillResult
  | LoginPlaceResult
  | { readonly outcome: "site"; readonly origin: string | null }
  | { readonly outcome: "notInControl" };

/**
 * The page a streamed frame showed: its main document, by loader id, where it was scrolled, and
 * when it was drawn, in ms since the epoch, which a scroll inside the page is checked against.
 */
export interface LoginFrameView {
  readonly document: string;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly at: number;
}

const MAX_VALUE_LENGTH = 4_096;

// Where the scroll watch keeps the time of the page's last scroll and the documents it watches.
const SCROLLS = "__t3PreviewScrolls";
// A scroll's event comes a frame or so after a picture already showing it can be drawn.
const SCROLL_SLACK_MS = 100;

/**
 * Notes when anything in the page scrolls (a box within it, the page, or a same-site frame) or
 * the page steps through its history without loading, so a tap on an older picture types nothing. It runs in the snapshot's world of each
 * new main document; a frame's document is watched once it loads, which counts as a change.
 */
const SCROLL_WATCH_SCRIPT = `(() => {
  if (window.frameElement !== null || globalThis[${JSON.stringify(SCROLLS)}]) return;
  const scrolls = { at: 0, stepped: 0, documents: new WeakSet(), watch: null };
  globalThis[${JSON.stringify(SCROLLS)}] = scrolls;
  const mark = () => {
    scrolls.at = Date.now();
  };
  // A history step's event comes as the step is taken, before any picture of the page it moves to,
  // so it gets no slack.
  const step = () => {
    scrolls.at = Date.now();
    scrolls.stepped = scrolls.at;
  };
  const frame = (element) => {
    try {
      const inner = element.contentDocument;
      if (inner && inner.defaultView && inner.defaultView.origin === self.origin) scrolls.watch(inner);
    } catch {}
  };
  scrolls.watch = (watched) => {
    if (scrolls.documents.has(watched) || !watched.defaultView) return;
    scrolls.documents.add(watched);
    const view = watched.defaultView;
    view.addEventListener("scroll", mark, { capture: true, passive: true });
    // A history step within the document, as an app moves between its pages, can redraw the page
    // without scrolling it; so can one in a frame.
    view.navigation?.addEventListener("currententrychange", step);
    view.addEventListener("popstate", step);
    view.addEventListener("hashchange", step);
    // A frame's load reaches its document, not the window.
    watched.addEventListener(
      "load",
      (event) => {
        const target = event.target;
        if (target && (target.tagName === "IFRAME" || target.tagName === "FRAME")) {
          mark();
          frame(target);
        }
      },
      { capture: true },
    );
    for (const element of watched.querySelectorAll("iframe, frame")) frame(element);
  };
  scrolls.watch(document);
})()`;

/** Starts the scroll watch in each main document the tab loads from now on, and in this one. */
export const watchLoginScrolls = async (cdp: CDPSession): Promise<void> => {
  // Scripts for new documents run only while this session's Page domain is on.
  await cdp.send("Page.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: SCROLL_WATCH_SCRIPT,
    worldName: SNAPSHOT_WORLD,
    runImmediately: true,
  });
};
const KINDS: ReadonlyArray<LoginFieldKind> = ["username", "password", "oneTimeCode"];

/**
 * What both scripts share, run first in the snapshot's isolated world of the main frame in one
 * synchronous turn: the origin it checks is the document's it types into, since a navigation a
 * handler starts can't land before the turn ends. Once one starts, nothing more is typed. A script
 * that sets `covers` has what it types drawn as dots, whatever the page makes of the field.
 */
const LOGIN_PRELUDE = `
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
  // Every answer goes through here. A page leaving for another site says so; one going on within
  // the site after a value went in (a code that submits itself) keeps the answer; any other
  // move means the values weren't all taken.
  const finish = (answer) => {
    watch.abort();
    if (leaving === null) return answer;
    let to = "";
    try {
      to = new URL(leaving).origin;
    } catch {}
    if (to === expected && typedAny) return answer;
    if (to === "" || to === expected) return { outcome: "failed" };
    const origin = /^https?:/.test(to) ? to : "";
    return typedAny ? { outcome: "siteChanged", origin, typed: true } : { outcome: "siteChanged", origin };
  };
  const TEXT_TYPES = ["text", "email", "tel", "number", "url", "search"];
  const inputs = [];
  const foreign = [];
  // Seen by the browser's own checks, with a box of real size. checkVisibility doesn't look past
  // a field's own document, so each frame holding it is checked too. Other ways a page can hide
  // a field are left to it: a trap on the chosen site gets a refused sign-in, not the value.
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    for (let at = element; at; at = at.ownerDocument.defaultView.frameElement) {
      if (at.checkVisibility && !at.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
        return false;
      }
      // A filter can fade a frame laid over the field shown, which a tap would then land in.
      for (let up = at; up; up = up.parentElement || up.getRootNode().host || null) {
        if (/opacity\\(\\s*0*(\\.0*)?%?\\s*\\)/.test(at.ownerDocument.defaultView.getComputedStyle(up).filter)) {
          return false;
        }
      }
    }
    return true;
  };
  // A same-site frame is read as part of the page; another site's counts only if it is big
  // enough to hold a login, since small ones are trackers, ads and captchas.
  const frameOrigin = (element) => {
    let origin = "";
    try {
      origin = new URL(element.src, location.href).origin;
    } catch {}
    // A sandboxed frame from the pinned site, or one sent elsewhere, has no origin to name.
    return origin === "null" || origin === expected ? "" : origin;
  };
  const sameSite = (element) => {
    let inner = null;
    try {
      inner = element.contentDocument;
    } catch {}
    return inner && inner.defaultView && inner.defaultView.origin === expected ? inner : null;
  };
  const collect = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) collect(element.shadowRoot);
      if (element.tagName === "INPUT") inputs.push(element);
      else if ((element.tagName === "IFRAME" || element.tagName === "FRAME") && visible(element)) {
        const inner = sameSite(element);
        if (inner) {
          collect(inner);
          continue;
        }
        const rect = element.getBoundingClientRect();
        if (rect.width >= 150 && rect.height >= 40) foreign.push(frameOrigin(element));
      }
    }
  };
  const recollect = () => {
    inputs.length = 0;
    foreign.length = 0;
    collect(document);
    return inputs.filter(usable);
  };
  // A field under inert can't be edited. closest() stops at a shadow root and at a frame's
  // document, so this climbs through each shadow host and same-site frame element as well.
  const inert = (node) => {
    for (let at = node; at; ) {
      if (at.closest("[inert]")) return true;
      const root = at.getRootNode();
      at = root.host || (root.defaultView && root.defaultView.frameElement) || null;
    }
    return false;
  };
  function usable(input) {
    return !input.matches(":disabled") && !input.readOnly && !inert(input) && visible(input);
  }
  const tokens = (input) => (input.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/);
  // A field marked for one purpose and also another ("cc-csc one-time-code") isn't clearly marked
  // for either; section and address-kind words name no purpose.
  const qualifiers = ["", "on", "off", "shipping", "billing", "home", "work", "mobile", "fax", "pager", "webauthn"];
  const purposesOf = (input) =>
    tokens(input).filter((token) => !qualifiers.includes(token) && !token.startsWith("section-"));
  const markedFor = (input, purpose, also = []) => {
    const purposes = purposesOf(input);
    return purposes.includes(purpose) && purposes.every((token) => token === purpose || also.includes(token));
  };
  // The run of alike single-character boxes a box belongs to, by where they sit alone, reaching
  // back as well as on: the box marked or tapped needn't be the first. A box on its own is a run
  // of one. Each box is the same size, on the same line, within a box's width of the last. A
  // focus style can grow or nudge the box focused, so sizes and lines match within a quarter box.
  const boxRun = (input, list) => {
    const first = list.indexOf(input);
    if (input.maxLength !== 1 || first < 0) return [input];
    const size = input.getBoundingClientRect();
    const across = Math.max(1, size.width / 4);
    const down = Math.max(1, size.height / 4);
    const alike = (other) => {
      const rect = other.getBoundingClientRect();
      return (
        other.maxLength === 1 &&
        // A box the page marks for something else, like a card's code, isn't one of the run.
        purposesOf(other).every((token) => token === "one-time-code") &&
        TEXT_TYPES.includes(other.type) &&
        other.form === input.form &&
        other.ownerDocument === input.ownerDocument &&
        Math.abs(rect.top - size.top) <= down &&
        Math.abs(rect.width - size.width) <= across &&
        Math.abs(rect.height - size.height) <= down
      );
    };
    // The gap between two boxes either way round, so a run laid out right to left is measured too.
    const near = (one, two) => {
      const a = one.getBoundingClientRect();
      const b = two.getBoundingClientRect();
      return Math.max(b.left - a.right, a.left - b.right) <= size.width;
    };
    let start = first;
    while (start > 0 && alike(list[start - 1]) && near(list[start - 1], list[start])) start -= 1;
    const boxes = [];
    for (const other of list.slice(start)) {
      if (!alike(other) || (boxes.length > 0 && !near(boxes[boxes.length - 1], other))) break;
      boxes.push(other);
    }
    return boxes;
  };
  const sameRun = (a, b) => a.length === b.length && a.every((box, index) => box === b[index]);
  // Weakly held, so a field the page drops takes its value with it.
  const marks = (globalThis[MARKS] ??= new Set());
  let covers = false;
  const setterOf = (input) =>
    Object.getOwnPropertyDescriptor(input.ownerDocument.defaultView.HTMLInputElement.prototype, "value")
      .set;
  // A number field drops what isn't a number, and any field drops a line break; that value
  // wasn't typed, and the field gets back what it had.
  const put = (input, value) => {
    const view = input.ownerDocument.defaultView;
    const setter = setterOf(input);
    const previous = input.value;
    setter.call(input, value);
    if (input.value !== value) {
      setter.call(input, previous);
      refusedNow = true;
      return false;
    }
    typedAny = true;
    // The agent's snapshot reads this world's marks and hides what was filled.
    marks.add(new WeakRef(input));
    if (covers) input.style.setProperty("-webkit-text-security", "disc", "important");
    input.dispatchEvent(new view.Event("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new view.Event("change", { bubbles: true }));
    return true;
  };
  // A run the page changes midway, a box taken away or one added, keeps no part of the code.
  const clear = (boxes) => {
    for (const box of boxes) {
      const view = box.ownerDocument.defaultView;
      setterOf(box).call(box, "");
      box.dispatchEvent(new view.Event("input", { bubbles: true, composed: true }));
      box.dispatchEvent(new view.Event("change", { bubbles: true }));
    }
  };
`;

/** Types the values the page clearly marks a field for, and leaves the rest untyped. */
const FILL_LOGIN_SCRIPT = `function (expected, values, stored) {
  ${LOGIN_PRELUDE}
  let candidates = recollect();
  // The marked fields: one each, or none. Two marked for one value leave it to a tap.
  const choose = () => {
    // A password field marked for something else, like a card's security code, is none of these.
    const passwords = candidates.filter(
      (input) =>
        input.type === "password" &&
        tokens(input).every((token) => qualifiers.includes(token) || token.startsWith("section-") || token === "current-password" || token === "new-password"),
    );
    const current = passwords.filter((input) => markedFor(input, "current-password"));
    const fresh = passwords.filter((input) => tokens(input).includes("new-password"));
    // The one marked current-password, or the page's only password field when none is marked
    // for a new one: beside a field for a new password, an unmarked one may be its repeat.
    const known =
      current.length === 1
        ? current[0]
        : current.length === 0 && fresh.length === 0 && passwords.length === 1
          ? passwords[0]
          : null;
    // A new account's password, and its repeat: the page's only password fields, all marked for it.
    const signUp =
      stored === true &&
      current.length === 0 &&
      (fresh.length === 1 || fresh.length === 2) &&
      fresh.length === passwords.length &&
      fresh.every(
        (input) =>
          markedFor(input, "new-password") &&
          input.form === fresh[0].form &&
          input.ownerDocument === fresh[0].ownerDocument,
      )
        ? fresh
        : [];
    const password = known ?? signUp[0] ?? null;
    const named = candidates.filter(
      (input) => TEXT_TYPES.includes(input.type) && markedFor(input, "username", ["email"]),
    );
    const emails =
      password && password.form
        ? candidates.filter(
            (input) =>
              input.type === "email" &&
              input.form === password.form &&
              // An email field the page marks for something else isn't the username's.
              purposesOf(input).every((token) => token === "email"),
          )
        : [];
    const username =
      named.length === 1 ? named[0] : named.length === 0 && emails.length === 1 ? emails[0] : null;
    // The code: one field marked one-time-code, or one run of boxes holding every marked one.
    // Where the page marks one box, the boxes beside it are the rest of the code; where it marks
    // several, the code goes only into those.
    const codes = candidates.filter(
      (input) => TEXT_TYPES.includes(input.type) && markedFor(input, "one-time-code"),
    );
    const run = codes.length > 0 ? boxRun(codes[0], codes.length > 1 ? codes : candidates) : [];
    const whole = codes.length > 0 && codes.every((input) => run.includes(input));
    return { username, password, repeat: signUp[1] ?? null, signUp: signUp.length > 0, oneTimeCode: whole ? codes[0] : null, codeRun: whole ? run : [] };
  };
  const fields = choose();
  // Focus runs the page's handlers, which can change, move, repurpose or add fields: the page is
  // read again and the choice made again just before a value goes in, and must be the same,
  // down to the same run of boxes.
  const fits = (input, kind, run) => {
    if (!input.isConnected || leaving !== null) return false;
    candidates = recollect();
    const now = choose();
    if (!now[kind]) return false;
    return run ? sameRun(now.codeRun, run) && run.includes(input) : now[kind] === input;
  };
  const setValue = (input, value, kind, run) => {
    input.focus();
    return fits(input, kind, run) && put(input, value);
  };
  // Code boxes of one character each take one character apiece: a run of alike boxes in a row,
  // one per character, or none of them.
  const setCode = (input, value) => {
    if (input.maxLength !== 1 || value.length < 2) return setValue(input, value, "oneTimeCode");
    const boxes = fields.codeRun;
    const characters = [...value];
    if (boxes.length !== characters.length) {
      refusedNow = true;
      return false;
    }
    const typed = [];
    for (const [index, character] of characters.entries()) {
      if (!setValue(boxes[index], character, "oneTimeCode", boxes)) {
        clear(typed);
        // The page may have kept what went in. The owner, who can tap the field, is told of none; an
        // agent may not take it that nothing was typed, or that the page marks no field.
        if (stored === true && typed.length > 0) refusedNow = true;
        return false;
      }
      typed.push(boxes[index]);
    }
    // Each box was checked as it took its character; what the page does once the code is in,
    // like submitting it or clearing the boxes away, is the page taking it.
    return true;
  };
  // A password goes into its field, a new one into its repeat as well or, where the page doesn't
  // take it there, into neither. Typing can bring up the repeat or put a new field in the place of
  // either, so the page is read again after each, a few times at most.
  const setPassword = (value) => {
    const typed = [];
    // A page for a new password that shortens or empties it would make an account with another
    // password than the stored one. What a sign-in page does to the one typed is its taking it.
    const holds = (input) => input.value === value || (!fields.signUp && typed.includes(input));
    let inBoth = false;
    let now = fields;
    for (let turn = 0; turn < 5; turn += 1) {
      // A page that has gone on from signing up, or to it, asks for something else.
      const live = now.signUp === fields.signUp ? [now.password, now.repeat].filter(Boolean) : [];
      const next = live.find((input) => !holds(input));
      if (!next) {
        if (fields.repeat && !inBoth && live.length < 2) break;
        // A copy that the page made of a filled field is hidden from the agent's snapshot too.
        for (const input of live) if (!typed.includes(input)) marks.add(new WeakRef(input));
        return true;
      }
      if (typed.includes(next) || !setValue(next, value, next === now.password ? "password" : "repeat")) break;
      typed.push(next);
      inBoth = live.length === 2 && live.every(holds);
      candidates = recollect();
      now = choose();
    }
    if (typed.length === 0) return false;
    // Emptied are the fields typed into and those the page put in their place, which may hold all
    // of it or a part.
    now = choose();
    const copies = [now.password, now.repeat].filter(
      (input) => input && (input.value === value || now.signUp === fields.signUp),
    );
    clear([...new Set([...typed, ...copies])]);
    refusedNow = true;
    return false;
  };
  const filled = [];
  const refused = [];
  for (const kind of ["username", "password", "oneTimeCode"]) {
    const value = values[kind];
    const field = fields[kind];
    if (typeof value !== "string" || value === "" || !field) continue;
    refusedNow = false;
    covers = stored === true && kind !== "username";
    const done =
      kind === "oneTimeCode" ? setCode(field, value)
      : kind === "password" ? setPassword(value)
      : setValue(field, value, kind);
    if (done) filled.push(kind);
    else if (refusedNow) refused.push(kind);
    if (leaving !== null) break;
  }
  if (stored === true && typedAny && filled.length + refused.length === 0) return finish({ outcome: "failed" });
  if (filled.length > 0 || refused.length > 0) {
    return finish(refused.length > 0 ? { outcome: "filled", filled, refused } : { outcome: "filled", filled });
  }
  // Another site's frame holds the login only when this page has no field to tap: on a page with
  // fields of its own, a frame is an embed, a video or a captcha.
  const typeable = candidates.some((input) => input.type === "password" || TEXT_TYPES.includes(input.type));
  if (foreign.length > 0 && !typeable) return finish({ outcome: "crossSiteFrame", origin: foreign[0] });
  return finish({ outcome: "noField" });
}`;

/**
 * Types one value into the field under a tap at (x, y) in the main frame's viewport, when the page
 * is scrolled as it was in the frame the tap was on and nothing in it has scrolled since. Same-site frames and open shadow roots are
 * stepped into; a password goes only into a password field, and nothing else ever does.
 */
const PLACE_LOGIN_SCRIPT = `function (expected, kind, value, x, y, seenX, seenY, seenAt) {
  ${LOGIN_PRELUDE}
  // A page whose scrolls aren't watched may have scrolled a box since the picture.
  const scrolls = globalThis[${JSON.stringify(SCROLLS)}];
  const scrolled = () =>
    !scrolls ||
    scrolls.at > seenAt + ${SCROLL_SLACK_MS} ||
    // The page's clock counts whole milliseconds and a picture's time can fall within one.
    scrolls.stepped >= Math.floor(seenAt) ||
    Math.abs(scrollX - seenX) > 1 ||
    Math.abs(scrollY - seenY) > 1;
  if (scrolled()) return finish({ outcome: "moved" });
  // The input under the point, or the input a label under it is for, or another site's frame.
  const hit = () => {
    let root = document;
    let px = x;
    let py = y;
    for (let depth = 0; depth < 16; depth += 1) {
      let element = root.elementFromPoint(px, py);
      while (element && element.shadowRoot) {
        const inner = element.shadowRoot.elementFromPoint(px, py);
        if (!inner || inner === element) break;
        element = inner;
      }
      if (!element) return { field: null };
      if (element.tagName === "INPUT") return { field: element };
      if (element.tagName !== "IFRAME" && element.tagName !== "FRAME") {
        // As with a click, a button or link inside a label doesn't stand for the label's field.
        const label = element.closest("label");
        const control =
          label && !label.contains(element.closest("a[href], button, select, textarea, summary"))
            ? label.control
            : null;
        return { field: control && control.tagName === "INPUT" ? control : null };
      }
      const inner = sameSite(element);
      if (!inner) return { foreign: frameOrigin(element) };
      // A frame scaled, turned or flipped by CSS, itself or by what holds it, doesn't map the
      // point simply, so it takes no tap.
      const rect = element.getBoundingClientRect();
      if (Math.abs(rect.width - element.offsetWidth) > 1 || Math.abs(rect.height - element.offsetHeight) > 1) {
        return { field: null };
      }
      const view = element.ownerDocument.defaultView;
      for (let at = element; at; at = at.parentElement || at.getRootNode().host || null) {
        const each = view.getComputedStyle(at);
        // A transform that only moves the frame maps the point as it is.
        const matrix = each.transform === "none" ? null : new view.DOMMatrixReadOnly(each.transform);
        const moved = !matrix || (matrix.is2D && matrix.a === 1 && matrix.b === 0 && matrix.c === 0 && matrix.d === 1);
        if (!moved || each.rotate !== "none" || (each.scale !== "none" && each.scale !== "1") || parseFloat(each.zoom) !== 1) {
          return { field: null };
        }
      }
      // A frame's document the watch hasn't seen may have scrolled unseen: watched from now on.
      if (!scrolls.documents.has(inner)) {
        scrolls.watch(inner);
        return { unwatched: true };
      }
      const style = view.getComputedStyle(element);
      px -= rect.left + element.clientLeft + parseFloat(style.paddingLeft);
      py -= rect.top + element.clientTop + parseFloat(style.paddingTop);
      root = inner;
    }
    return { field: null };
  };
  const found = hit();
  if (found.unwatched) return finish({ outcome: "moved" });
  if (found.foreign !== undefined) return finish({ outcome: "crossSiteFrame", origin: found.foreign });
  const field = found.field;
  if (!field || !usable(field)) return finish({ outcome: "notField" });
  // Why a field can't take this kind of value, or null when it can.
  const unfit = (input) =>
    kind === "password"
      ? input.type !== "password" ? { outcome: "wrongField", field: "notPassword" }
        : tokens(input).includes("new-password") ? { outcome: "wrongField", field: "newPassword" }
        : null
      : input.type === "password" ? { outcome: "wrongField", field: "password" }
        : !TEXT_TYPES.includes(input.type) ? { outcome: "notField" }
        : null;
  if (unfit(field)) return finish(unfit(field));
  // A code tapped into a box of one character goes over the run of alike boxes beside it.
  const characters = [...value];
  const run = kind === "oneTimeCode" && field.maxLength === 1 && characters.length > 1
    ? boxRun(field, recollect())
    : null;
  if (run && run.length !== characters.length) return finish({ outcome: "refused" });
  // Focus runs the page's handlers: the page must still be scrolled as it was, with the same
  // field under the tap, still of a kind for the value, and the same boxes beside it.
  const still = (box) =>
    leaving === null &&
    field.isConnected &&
    usable(field) &&
    !scrolled() &&
    !unfit(field) &&
    !unfit(box) &&
    hit().field === field &&
    (!run || sameRun(boxRun(field, recollect()), run));
  const boxes = run ?? [field];
  const parts = run ? characters : [value];
  const typed = [];
  for (const [index, box] of boxes.entries()) {
    box.focus({ preventScroll: true });
    if (!still(box)) {
      clear(typed);
      return finish({ outcome: "moved" });
    }
    if (!put(box, parts[index])) {
      clear(typed);
      return finish({ outcome: "refused" });
    }
    typed.push(box);
  }
  const named =
    run ? "boxes"
    : field.type === "password" ? "password"
    : ["email", "tel", "number"].includes(field.type) ? field.type
    : "text";
  return finish({ outcome: "placed", kind, field: named });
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
        ? { outcome: "filled", filled: kinds(record.filled), refused }
        : { outcome: "filled", filled: kinds(record.filled) };
    }
    case "noField":
      return { outcome: "noField" };
    default:
      return asCommon(record);
  }
};

const PLACED_FIELDS: ReadonlyArray<LoginPlacedField> = [
  "password",
  "email",
  "tel",
  "number",
  "text",
  "boxes",
];

const asPlaceResult = (value: unknown): LoginPlaceResult => {
  if (typeof value !== "object" || value === null) return { outcome: "failed" };
  const record = value as Record<string, unknown>;
  switch (record.outcome) {
    case "placed": {
      const kind = KINDS.find((each) => each === record.kind);
      const field = PLACED_FIELDS.find((each) => each === record.field);
      return kind && field ? { outcome: "placed", kind, field } : { outcome: "failed" };
    }
    case "wrongField":
      return record.field === "notPassword" ||
        record.field === "newPassword" ||
        record.field === "password"
        ? { outcome: "wrongField", field: record.field }
        : { outcome: "failed" };
    case "notField":
    case "moved":
    case "refused":
      return { outcome: record.outcome };
    default:
      return asCommon(record);
  }
};

/** The answers a fill and a placement share. */
const asCommon = (
  record: Record<string, unknown>,
):
  | { readonly outcome: "siteChanged"; readonly origin: string; readonly typed?: true }
  | { readonly outcome: "crossSiteFrame"; readonly origin: string }
  | { readonly outcome: "failed" } => {
  switch (record.outcome) {
    case "siteChanged":
      return typeof record.origin !== "string"
        ? { outcome: "failed" }
        : record.typed === true
          ? { outcome: "siteChanged", origin: record.origin, typed: true }
          : { outcome: "siteChanged", origin: record.origin };
    case "crossSiteFrame":
      return typeof record.origin === "string"
        ? { outcome: "crossSiteFrame", origin: record.origin }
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

export interface LoginPlace {
  readonly origin: string;
  readonly kind: LoginFieldKind;
  readonly value: string;
  readonly x: number;
  readonly y: number;
  /** The page the tapped frame showed, as the stream recorded it; null when it doesn't know. */
  readonly seen: LoginFrameView | null;
}

const coordinate = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1_000_000;

const frameView = (value: unknown): LoginFrameView | null => {
  if (typeof value !== "object" || value === null) return null;
  const { document, scrollX, scrollY, at } = value as Record<string, unknown>;
  return typeof document === "string" &&
    coordinate(scrollX) &&
    coordinate(scrollY) &&
    typeof at === "number" &&
    Number.isFinite(at) &&
    at > 0
    ? { document, scrollX, scrollY, at }
    : null;
};

/** A place request with the frame view the stream attached, or null when it isn't one. */
export const loginPlace = (message: Record<string, unknown>): LoginPlace | null => {
  const origin = loginOrigin(message.origin);
  const kind = KINDS.find((each) => each === message.kind);
  const { value, x, y } = message;
  if (origin === null || kind === undefined || !coordinate(x) || !coordinate(y)) return null;
  if (typeof value !== "string" || value === "" || value.length > MAX_VALUE_LENGTH) return null;
  return { origin, kind, value, x, y, seen: frameView(message.seen) };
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

/**
 * The snapshot's isolated world in the main frame's document. Given a document, the world must be
 * made in it: read before and after, since the world goes into whichever document is current.
 */
const inMainWorld = async (cdp: CDPSession, document?: string): Promise<number | "moved"> => {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  if (document !== undefined && frameTree.frame.loaderId !== document) return "moved";
  // A navigation destroys this world, so a call into it cannot reach a newer document.
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: SNAPSHOT_WORLD,
  });
  if (document === undefined) return executionContextId;
  const after = await cdp.send("Page.getFrameTree");
  return after.frameTree.frame.loaderId === document ? executionContextId : "moved";
};

/** The main frame's origin as its document has it, ASCII and null unless it is http(s). */
const siteOf = async (cdp: CDPSession): Promise<{ readonly origin: string | null } | undefined> => {
  try {
    const executionContextId = await within(inMainWorld(cdp));
    if (typeof executionContextId !== "number") return undefined;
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
 * Runs a sign-in script in the main frame's document with the user's gesture. `silent` when the
 * renderer didn't answer in time; `moved` when the document isn't the one asked for.
 */
const runLoginScript = async (
  cdp: CDPSession,
  functionDeclaration: string,
  args: ReadonlyArray<unknown>,
  document?: string,
): Promise<{ readonly value: unknown } | "silent" | "moved" | "failed"> => {
  try {
    // A renderer that doesn't answer gets nothing typed. One that stops answering once the call
    // has gone may run it later, behind the same site check.
    const executionContextId = await within(inMainWorld(cdp, document));
    if (executionContextId === undefined) return "silent";
    if (executionContextId === "moved") return "moved";
    const answer = await within(
      cdp.send("Runtime.callFunctionOn", {
        functionDeclaration,
        executionContextId,
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        userGesture: true,
      }),
    );
    if (answer === undefined) return "silent";
    return answer.exceptionDetails ? "failed" : { value: answer.result.value };
  } catch {
    return "failed";
  }
};

/**
 * `fillLogin` for a login the agent asked for, into `document` alone, the main document by loader id.
 * What it types is drawn as dots.
 */
export const fillStoredLogin = async (
  cdp: CDPSession,
  document: string,
  origin: string,
  values: LoginValues,
): Promise<LoginFillResult> => fill(cdp, [origin, values, true], origin, document);

/** After a call that failed: whether the page has since left `origin`, which says why. */
const leftSite = async (cdp: CDPSession, origin: string) => {
  const now = await siteOf(cdp);
  return now && now.origin !== origin
    ? ({ outcome: "siteChanged", origin: now.origin ?? "" } as const)
    : null;
};

/**
 * Types sign-in values into the fields the main frame's document clearly marks for them when it
 * is still on `origin`, without submitting. Errors become `failed` and carry nothing on, since a
 * CDP error may quote the call that raised it; one that came of the page leaving the site says so.
 */
export const fillLogin = async (
  cdp: CDPSession,
  origin: string,
  values: LoginValues,
): Promise<LoginFillResult> => fill(cdp, [origin, values], origin);

const fill = async (
  cdp: CDPSession,
  args: ReadonlyArray<unknown>,
  origin: string,
  document?: string,
): Promise<LoginFillResult> => {
  const answer = await runLoginScript(cdp, FILL_LOGIN_SCRIPT, args, document);
  if (typeof answer === "object") return asResult(answer.value);
  // A navigation destroys the world mid-call; the page's site now tells whether it left.
  return (answer !== "silent" && (await leftSite(cdp, origin))) || { outcome: "failed" };
};

/**
 * Types one value into the field under a tap, when the page is still on `origin` and still the
 * document and scroll the tapped frame showed; otherwise nothing, and the answer says why.
 */
export const placeLogin = async (cdp: CDPSession, place: LoginPlace): Promise<LoginPlaceResult> => {
  // A tap on no known picture types nothing, but a page off the site still clears the values.
  if (place.seen === null) return (await leftSite(cdp, place.origin)) ?? { outcome: "moved" };
  const { origin, kind, value, x, y, seen } = place;
  const answer = await runLoginScript(
    cdp,
    PLACE_LOGIN_SCRIPT,
    [origin, kind, value, x, y, seen.scrollX, seen.scrollY, seen.at],
    seen.document,
  );
  if (typeof answer === "object") return asPlaceResult(answer.value);
  if (answer === "silent") return { outcome: "failed" };
  // Another document, or a call a navigation broke: a page off the site clears the values.
  const left = await leftSite(cdp, origin);
  return left ?? (answer === "moved" ? { outcome: "moved" } : { outcome: "failed" });
};
