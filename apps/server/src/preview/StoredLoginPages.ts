import type {
  PreviewAutomationClickInput,
  PreviewAutomationPressInput,
  PreviewAutomationRequest,
} from "@t3tools/contracts/previewAutomation";

import { dottedPattern, MASKED_VALUE } from "./ServerBrowserPage.ts";

/**
 * Which documents an agent's scripts may have reached, and which hold a stored login that V3 Studio
 * typed, for the tabs that can script each other: one opened by itself and the popups that came of it.
 * A stored login goes only into a document no such script can wait in, and afterwards no script goes
 * near it. Documents are named by their loader ids.
 */
export class StoredLoginPages {
  /** Each open tab's document. */
  private readonly current = new Map<object, string>();
  private readonly scripted = new Set<string>();
  private readonly typed = new Set<string>();
  /** What was typed, in memory alone: a page's console lines and requests are heard of after it is gone. */
  private readonly secrets = new Set<string>();
  private inText: RegExp | undefined;
  /** A script ran out of time and may still run, in whatever document is there by then. */
  private late = false;

  loaded(tab: object, document: string) {
    // A popup's first document could be scripted by its opener before this heard of it.
    const reachable =
      (!this.current.has(tab) && this.scripted.size > 0) ||
      this.current.entries().some(([other, held]) => other !== tab && this.scripted.has(held));
    this.current.set(tab, document);
    if (reachable) this.scripted.add(document);
  }

  closed(tab: object) {
    this.current.delete(tab);
  }

  /** An agent's script runs in one of the tabs, from which it reaches them all. */
  async script<A>(run: () => Promise<A>, ranOut: (cause: unknown) => boolean): Promise<A> {
    const mark = () => {
      for (const document of this.current.values()) this.scripted.add(document);
    };
    mark();
    try {
      return await run();
    } catch (cause) {
      if (ranOut(cause)) this.late = true;
      throw cause;
    } finally {
      // It may have run in a document this heard of only since.
      mark();
    }
  }

  isScripted(tab: object) {
    const document = this.current.get(tab);
    return this.late || document === undefined || this.scripted.has(document);
  }

  holdsLogin(tab: object) {
    const document = this.current.get(tab);
    return document !== undefined && this.typed.has(document);
  }

  /** Closes the tab's document to scripts, before `secrets` go into it; `undo` when none did. */
  close(tab: object, secrets: ReadonlyArray<string>) {
    const document = this.current.get(tab)!;
    const before = this.typed.has(document);
    const fresh = secrets.filter((secret) => !this.secrets.has(secret));
    for (const secret of fresh) this.secrets.add(secret);
    this.hideSecrets();
    this.typed.add(document);
    return {
      document,
      undo: () => {
        for (const secret of fresh) this.secrets.delete(secret);
        this.hideSecrets();
        if (!before) this.typed.delete(document);
      },
    };
  }

  private hideSecrets() {
    this.inText = dottedPattern([...this.secrets]);
  }

  /** What a page of the tabs said, with every password and code typed into one of them as dots. */
  hide(text: string) {
    if (!this.inText) return text;
    let whole = text.replace(this.inText, MASKED_VALUE);
    for (const secret of this.secrets) whole = withoutEncoded(whole, secret);
    if (!whole.includes(CUT)) return whole;
    const parts = whole.split(CUT);
    return parts
      .map((part, at) => {
        const ended = at < parts.length - 1 ? this.hideStart(part) : part;
        return at > 0 ? this.hideEnd(ended) : ended;
      })
      .join(CUT);
  }

  /** `text` without the start of a secret that it ends with, cut off there. */
  private hideStart(text: string) {
    for (const secret of this.secrets) {
      for (let length = Math.min(secret.length, text.length); length >= SHORTEST_PART; length--) {
        if (text.endsWith(secret.slice(0, length))) return text.slice(0, -length) + MASKED_VALUE;
      }
    }
    return text;
  }

  private hideEnd(text: string) {
    for (const secret of this.secrets) {
      for (let length = Math.min(secret.length, text.length); length >= SHORTEST_PART; length--) {
        if (text.startsWith(secret.slice(-length))) return MASKED_VALUE + text.slice(length);
      }
    }
    return text;
  }

  /** Why the agent can't do this now, in words for it; null when it can. */
  refusal(tab: object, operation: PreviewAutomationRequest["operation"], input: unknown) {
    if (operation === "evaluate") {
      return this.current.values().some((document) => this.typed.has(document))
        ? `Scripts don't run now: V3 Studio typed a stored login into ${
            this.holdsLogin(tab) ? "this page" : "a page this tab can reach"
          }. ${AGAIN}`
        : null;
    }
    if (!this.holdsLogin(tab)) return null;
    const refused = (what: string) =>
      `${what} on this page: V3 Studio typed a stored login into it. ${AGAIN}`;
    if (operation === "drag") return refused("Dragging doesn't work");
    if (operation === "press") {
      const { key, modifiers = [] } = input as PreviewAutomationPressInput;
      if (/Control|Meta|Alt/.test([...modifiers, key].join("+"))) {
        return refused("Keys with Control, Alt or Meta, such as copy, don't work");
      }
    }
    if (operation === "click" && (input as PreviewAutomationClickInput).button === "middle") {
      return refused("The middle button, which can paste, doesn't work");
    }
    const { locator, selector, text } = (input ?? {}) as Partial<
      Record<"locator" | "selector" | "text", string>
    >;
    // Its answers would tell a text the page shows sign by sign.
    if (operation === "waitFor" && text !== undefined) {
      return refused("Waiting for a text, unlike for `urlIncludes`, doesn't work");
    }
    const named = locator ?? selector;
    if (named !== undefined && !/^\s*aria-ref\s*=\s*\S+\s*$/.test(named)) {
      return refused("Only a ref from a fresh snapshot, as in aria-ref=t3-1-e2, names an element");
    }
    return null;
  }
}

/** How a browser shortens a long text inside an object that a page logs: its middle gone. */
const CUT = "…";
const SHORTEST_PART = 4;

/**
 * `text` without `secret` as an address has it. Which characters are encoded there depends on the part
 * and the page. No pattern for this: one for a long password is too large, and its error would quote it.
 */
const withoutEncoded = (text: string, secret: string) => {
  const signs = Array.from(secret, (sign) => ({
    encoded: [...Buffer.from(sign)]
      .map((byte) => `%${byte.toString(16).padStart(2, "0")}`)
      .join(""),
    raw: sign === " " ? [" ", "+"] : sign === "\\" ? ["\\", "/"] : [sign],
  }));
  const endAt = (start: number) => {
    let at = start;
    for (const { encoded, raw } of signs) {
      if (
        text.startsWith("%", at) &&
        text.slice(at, at + encoded.length).toLowerCase() === encoded
      ) {
        at += encoded.length;
        continue;
      }
      const found = raw.find((form) => text.startsWith(form, at));
      if (found === undefined) return undefined;
      at += found.length;
    }
    return at;
  };
  let left = "";
  let kept = 0;
  for (let at = 0; at < text.length; at++) {
    const end = endAt(at);
    // As it is, a short one may be part of a word; `dottedPattern` has looked at those.
    if (end === undefined || (secret.length < SHORTEST_PART && text.slice(at, end) === secret))
      continue;
    left += text.slice(kept, at) + MASKED_VALUE;
    kept = end;
    at = end - 1;
  }
  return left + text.slice(kept);
};

const AGAIN =
  "Everything works again once another page has loaded there: after the sign-in goes on, or with preview_navigate, which can also load this page anew.";
