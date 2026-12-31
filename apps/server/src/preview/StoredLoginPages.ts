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
  /**
   * What was typed or was about to be, each with its pattern in a text, in memory alone: a page's console lines and
   * requests are heard of after it is gone.
   */
  private readonly secrets = new Map<string, RegExp>();
  /** A script ran out of time and may still run, in whatever document is there by then. */
  private late = false;
  /** How many things agents are doing in the tabs right now. */
  private doing = 0;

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

  /** An agent does something in one of the tabs, such as a snapshot, whose answer may show them later than it began. */
  async act<A>(run: () => Promise<A>): Promise<A> {
    this.doing += 1;
    try {
      return await run();
    } finally {
      this.doing -= 1;
    }
  }

  /** While this is so, no login is typed: what `refusal` let through would see it come. */
  get busy() {
    return this.doing > 0;
  }

  isScripted(tab: object) {
    const document = this.current.get(tab);
    return this.late || document === undefined || this.scripted.has(document);
  }

  holdsLogin(tab: object) {
    const document = this.current.get(tab);
    return document !== undefined && this.typed.has(document);
  }

  /**
   * Closes the tab's document to scripts, before `secrets` go into it; `undo` when none did. They stay
   * hidden all the same, since another of the tabs may be getting them just then.
   */
  close(tab: object, secrets: ReadonlyArray<string>) {
    const document = this.current.get(tab)!;
    const before = this.typed.has(document);
    // Also as a title or a field's label has it, where spaces are joined.
    for (const secret of secrets.flatMap((value) => [value, value.trim().replace(/\s+/g, " ")]))
      if (secret !== "") this.secrets.set(secret, dottedPattern([secret])!);
    this.typed.add(document);
    return { document, undo: () => void (before || this.typed.delete(document)) };
  }

  /** What a snapshot of the tab must hide, wherever the page shows it. */
  typedInto(tab: object) {
    return this.holdsLogin(tab) ? [...this.secrets.keys()] : [];
  }

  /** What a page of the tabs said, with every password and code typed into one of them as dots. */
  hide(text: string) {
    // All are found before one is hidden: one may be a part of another.
    const found = [...this.secrets]
      .flatMap(([secret, inText]) => [
        ...text
          .matchAll(inText)
          .map((match) => [match.index, match.index + match[0].length] as const),
        ...encodedIn(text, secret),
      ])
      .toSorted(([a], [b]) => a - b);
    let shown = "";
    let at = 0;
    for (const [start, end] of found) {
      if (start >= at) shown += text.slice(at, start) + MASKED_VALUE;
      at = Math.max(at, end);
    }
    return shown + text.slice(at);
  }

  /** `hide` for a console line. The browser shortens what a page logs, which can leave a part of a login. */
  hideLine(text: string) {
    return this.secrets.size > 0 && /…|\.\.\./.test(text) ? SHORTENED : this.hide(text);
  }

  /** Why the agent can't do this now, in words for it; null when it can. */
  refusal(tab: object, operation: PreviewAutomationRequest["operation"], input: unknown) {
    if (!this.holdsLogin(tab)) {
      // That page may write what it holds into this one, or read what is done here.
      return !SEES_NOTHING.has(operation) &&
        this.current.values().some((document) => this.typed.has(document))
        ? "This tab has to wait: V3 Studio typed a stored login into a page that can reach it. It works again once that page's tab is closed or has loaded another page: after the sign-in goes on, or with preview_navigate there."
        : null;
    }
    const refused = (what: string) =>
      `${what} on this page: V3 Studio typed a stored login into it. ${AGAIN}`;
    if (operation === "evaluate") return refused("Scripts don't run");
    if (operation === "drag") return refused("Dragging doesn't work");
    // Only a snapshot has what the page shows of the login covered first.
    if (operation === "recordingStart") return refused("Recording doesn't work");
    // The browser's own menu can copy what a field shows.
    if (operation === "click" && (input as PreviewAutomationClickInput).button === "right") {
      return refused("Right-clicking doesn't work");
    }
    if (operation === "press") {
      const { key, modifiers = [] } = input as PreviewAutomationPressInput;
      const keys = [...modifiers, key].join("+");
      // Which keys copy or cut differs by system, so only what surely doesn't is let through.
      if (keys === "ContextMenu" || (keys !== "Shift+Tab" && /.\+|\+./.test(keys))) {
        return refused(
          "Only single keys and Shift+Tab, nothing such as copy or the menu key, work",
        );
      }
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

/** What a tab that a login's page can reach may still do. */
const SEES_NOTHING: ReadonlySet<PreviewAutomationRequest["operation"]> = new Set([
  "navigate",
  "resize",
  "setColorScheme",
] as const);

const SHORTENED =
  "(Left out: a stored login was typed in this tab, and a shortened line can hold a part of it.)";

/**
 * Where `text` has `secret` as an address has it. Which characters are encoded there depends on the part
 * and the page. No pattern for this: one for a long password is too large, and its error would quote it.
 */
const encodedIn = (text: string, secret: string) => {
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
      const form = raw.find((one) => text.startsWith(one, at));
      if (form === undefined) return undefined;
      at += form.length;
    }
    return at;
  };
  const found: Array<readonly [start: number, end: number]> = [];
  for (let start = 0; start < text.length; start++) {
    const end = endAt(start);
    // As it is, a short one may be part of a word; `dottedPattern` looks at those.
    if (end !== undefined && text.slice(start, end) !== secret) found.push([start, end]);
  }
  return found;
};

const AGAIN =
  "Everything works again once another page has loaded there: after the sign-in goes on, or with preview_navigate, which can also load this page anew.";
