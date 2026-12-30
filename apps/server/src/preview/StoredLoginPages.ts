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
  private hidden: RegExp | undefined;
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
    this.hidden = dottedPattern(
      [...this.secrets].flatMap((secret) => [
        secret,
        encodeURIComponent(secret),
        // As a form sends it.
        new URLSearchParams([["", secret]]).toString().slice(1),
      ]),
    );
  }

  /** What a page of the tabs said, with every password and code typed into one of them as dots. */
  hide(text: string) {
    return this.hidden ? text.replace(this.hidden, MASKED_VALUE) : text;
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

const AGAIN =
  "Everything works again once another page has loaded there: after the sign-in goes on, or with preview_navigate, which can also load this page anew.";
