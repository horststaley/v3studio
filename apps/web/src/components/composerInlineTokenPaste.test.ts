import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { importPastedComposerText, readPastedComposerClipboard } from "./composerInlineTokenPaste";

const thread = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};
const clipboard = (data: Record<string, string>) =>
  readPastedComposerClipboard({ getData: (type) => data[type] ?? "" });
const chip = (title: string) =>
  `[${title}](t3-context://v1/thread/${threadContextRecord(thread, title).contextId})`;

/** Imports every record it is offered, as the composer does for a thread its agent can read. */
const importAll =
  (imported: Array<ComposerContextClipboardFragment>) =>
  (fragment: ComposerContextClipboardFragment) => {
    imported.push(fragment);
    return new Map(fragment.records.map((record) => [record.contextId, record.contextId]));
  };

describe("importPastedComposerText", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("pastes a copied thread link back as the chip it was copied from", () => {
    const target = threadChipCopyTarget(thread, "Fix the login flow", "https://host.example.test");
    const imported: Array<ComposerContextClipboardFragment> = [];
    const paste = clipboard({
      "text/plain": `See ${target.value}`,
      [COMPOSER_CONTEXT_CLIPBOARD_MIME]: encodeComposerContextFragment(target.fragment!)!,
    });
    expect(paste.hasCopiedContext).toBe(true);
    const text = importPastedComposerText(paste, importAll(imported));
    expect(text).toBe(`See ${chip("Fix the login flow")}`);
    expect(imported.map((fragment) => fragment.records)).toEqual([target.fragment!.records]);
  });

  it("only keeps the paste inline when it references the copied thread on its machine", () => {
    const target = threadChipCopyTarget(thread, "Fix the login flow", "https://host.example.test");
    const other = "https://host.example.test/threads/env-2/thread-1";
    const paste = (text: string) =>
      clipboard({
        "text/plain": text,
        [COMPOSER_CONTEXT_CLIPBOARD_MIME]: encodeComposerContextFragment(target.fragment!)!,
      });
    expect(paste(other).hasCopiedContext).toBe(false);
    expect(paste(`${target.value} ${other}`).hasCopiedContext).toBe(true);
    expect(paste(`${other} ${target.value}`).hasCopiedContext).toBe(true);
  });

  it("makes a chip of a v2 link pasted without T3's clipboard format", () => {
    const text = importPastedComposerText(
      clipboard({ "text/plain": "[Login](t3-thread://v2/env-1/thread-1)" }),
      importAll([]),
    );
    expect(text).toBe(chip("Login"));
    const withBrackets = clipboard({
      "text/plain": String.raw`[Fix \[login\]](https://app.t3.codes/threads/env-1/thread-1)`,
    });
    expect(importPastedComposerText(withBrackets, importAll([]))).toBe(chip("Fix login"));
  });

  it("makes a chip of a thread link through this web app's own origin, as rendered chips copy", () => {
    vi.stubGlobal("window", {
      location: { protocol: "https:", origin: "https://host.example.test" },
    });
    const own = "[Login](https://host.example.test/threads/env-1/thread-1)";
    expect(importPastedComposerText(clipboard({ "text/plain": own }), importAll([]))).toBe(
      chip("Login"),
    );
    // Another web app's thread links stay links without the copy's record.
    const other = "[Login](https://other.example.test/threads/env-1/thread-1)";
    expect(importPastedComposerText(clipboard({ "text/plain": other }), importAll([]))).toBe(other);
  });

  it("imports CRLF and CR clipboard text with LF line breaks", () => {
    expect(
      importPastedComposerText(clipboard({ "text/plain": "x\r\n\r\ny\rz" }), () => new Map()),
    ).toBe("x\n\ny\nz");
  });
});
