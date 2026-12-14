// oxlint-disable effecttsgo/node-builtin-import -- Bundler plugins run inside Vite and tsdown, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { CLI_NAME, PRODUCT_NAME, rebrandText, UPSTREAM_NAME } from "@t3tools/shared/brand";
import { rebrandCatalog } from "@t3tools/shared/brandCatalog";
import { Rolldown } from "vite-plus/pack";

const TRANSLATION_CATALOG = /[\\/]i18n[\\/]translations[\\/]([\w-]+)\.json$/;

interface SyntaxNode {
  readonly type?: string;
  readonly start?: number;
  readonly end?: number;
  readonly value?: unknown;
  readonly key?: { readonly name?: unknown; readonly value?: unknown };
}

interface StringSpan {
  readonly start: number;
  readonly end: number;
  /** The string the code spells, escapes resolved. */
  readonly text: string;
  /** An element's only child, where even a bare `t3` is the command shown. */
  readonly child: boolean;
  /** Writes `text` back as code of the same kind. */
  readonly spell: (text: string) => string;
}

// Inside a template, a backslash, backtick or `${` would end or change it.
const spellTemplate = (text: string) => text.replace(/\\|`|\$\{/g, (match) => `\\${match}`);

/**
 * A chunk's strings and template text, so renames never touch its identifiers or escapes. A bare
 * `t3` is an id the rename keeps, except as an element's only child (`<code>t3</code>`).
 */
function stringSpans(program: unknown): ReadonlyArray<StringSpan> {
  const spans: Array<StringSpan> = [];
  const children = new WeakSet<object>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (node === null || typeof node !== "object") return;
    const { type, start, end, value, key } = node as SyntaxNode;
    if (type === "Property" && (key?.name ?? key?.value) === "children") {
      if (value !== null && typeof value === "object") children.add(value);
    }
    if (start !== undefined && end !== undefined) {
      if (type === "Literal" && typeof value === "string") {
        const child = children.has(node);
        spans.push({ start, end, text: value, child, spell: (text) => JSON.stringify(text) });
      }
      const cooked = (value as { cooked?: unknown } | undefined)?.cooked;
      if (type === "TemplateElement" && typeof cooked === "string") {
        spans.push({ start, end, text: cooked, child: false, spell: spellTemplate });
      }
    }
    for (const child of Object.values(node)) visit(child);
  };
  visit(program);
  return spans.sort((a, b) => a.start - b.start);
}

/**
 * Puts the fork's name in a bundle wherever upstream's shows, and its command wherever text names
 * upstream's `t3`. It runs after GT's compiler has hashed each message, so translation catalogs keep
 * their keys.
 */
export function rebrandPlugin() {
  return {
    name: "t3code:rebrand",
    enforce: "pre",
    transform(code: string, id: string) {
      const locale = TRANSLATION_CATALOG.exec(id)?.[1];
      if (locale === undefined || locale === "en") return null;
      const english = NodeFS.readFileSync(NodePath.join(NodePath.dirname(id), "en.json"), "utf8");
      return {
        code: JSON.stringify(rebrandCatalog(JSON.parse(code), JSON.parse(english))),
        moduleType: "json",
        map: null,
      };
    },
    renderChunk(code: string) {
      const renamed = new Rolldown.RolldownMagicString(code);
      const renameName = (start: number, end: number) => {
        const text = code.slice(start, end);
        const named = text.replace(UPSTREAM_NAME, PRODUCT_NAME);
        if (named !== text) renamed.overwrite(start, end, named);
      };
      let from = 0;
      for (const span of stringSpans(this.parse(code))) {
        if (span.start < from) continue;
        renameName(from, span.start);
        from = span.end;
        const text = span.child && span.text === "t3" ? CLI_NAME : rebrandText(span.text);
        if (text === span.text) renameName(span.start, span.end);
        else renamed.overwrite(span.start, span.end, span.spell(text));
      }
      renameName(from, code.length);
      if (!renamed.hasChanged()) return null;
      return { code: renamed.toString(), map: renamed.generateMap({ hires: true }).toString() };
    },
    transformIndexHtml: { order: "post", handler: rebrandText },
  } satisfies Rolldown.Plugin & {
    readonly enforce: "pre";
    readonly transformIndexHtml: { order: "post"; handler: (html: string) => string };
  };
}
