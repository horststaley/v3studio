// oxlint-disable effecttsgo/node-builtin-import -- Reads the shipped source the way the build does, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { KEPT_T3_NAME, KEPT_T3_STEM, rebrandText, SHORTHAND } from "@t3tools/shared/brand";
import { mixedShorthandMessages, rebrandCatalog } from "@t3tools/shared/brandCatalog";
import ts from "typescript-legacy";
import { expect, it } from "vite-plus/test";

const ROOT = NodeURL.fileURLToPath(new URL("../..", import.meta.url));

const SHIPPED = [
  "apps/{server,web,desktop,mobile}/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  "apps/desktop/gnome-extension/**/*.js",
  "packages/*/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  // The apps' names, descriptions and the permission prompts the OS shows, renamed by
  // `rebrandConfig` and `rebrandText`.
  "apps/mobile/app.config.ts",
  "scripts/build-desktop-artifact.ts",
];
// The web build's pages (the app's shell and the EPUB viewer), which it renames whole.
const PAGES = "apps/web/*.html";
const isPage = (at: string) => at.endsWith(".html");
// Whose product name the desktop build renames into the app's name.
const DESKTOP_PACKAGE = "apps/desktop/package.json";
// The orchestration story harness is test code: only tests import it.
const NOT_SHIPPED =
  /\.test\.|\/test\/|\/__tests__\/|testkit|\/fixtures\/|\/orchestration-v2\/story\//;
const UNCHECKED = new Set([
  // The swap itself, which spells the names it replaces.
  "packages/shared/src/brand.ts",
  "packages/shared/src/brandCatalog.ts",
]);
// Code a string holds, which the server writes into Pi's extension folder: its strings reach the
// agent, its line comments never do.
const EMBEDDED_CODE = new Set(["packages/provider-pi/src/server/mcpExtensionSource.ts"]);
// Shipped as written, with no rename pass, so its text may not say "T3" for the app at all.
const NOT_RENAMED = "apps/desktop/gnome-extension/";
// Its bundle also ships metadata GNOME shows: the extension's name and description.
const GNOME_BUNDLE = "apps/desktop/gnome-extension/bundle.json";

// "T3" as a word, inflected too ("T3s"), not inside a code name ("T3CODE_HOME", "T3DeviceStream").
const SAYS_T3 = /\bT3(?![A-Z\d_])/;
// Such a "T3" in renamed text: upstream's full name stays only with a no-break space.
const RENAMED_SAYS_T3 = new RegExp(String.raw`${SAYS_T3.source}(?!\u00a0Code\b)`);

// A comment in the stylesheet the diff theme holds as a string; never shown.
const STYLESHEET_COMMENT = "T3 blue";

const read = (path: string) => NodeFS.readFileSync(NodePath.join(ROOT, path), "utf8");

/**
 * The text a JSX element holds as it shows, in its children and attributes, with character
 * references ("T&#51;") decoded the way its build decodes them.
 */
function decodeJsx(element: string): string {
  const { outputText } = ts.transpileModule(element, {
    compilerOptions: { jsx: ts.JsxEmit.React },
    fileName: "element.tsx",
  });
  // `React.createElement(type, props, ...children)`: its strings after the type are the text.
  let shown = "";
  const collect = (node: ts.Node): void => {
    if (ts.isStringLiteral(node)) shown += node.text;
    ts.forEachChild(node, collect);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) node.arguments.slice(1).forEach(collect);
    else ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("element.js", outputText, ts.ScriptTarget.Latest));
  return shown;
}

// An HTML character reference, which a page's rename sees as written. A browser decodes a numeric
// one with its semicolon left out too ("T&#51 server"), and a hex one with either "x".
const CHARACTER_REFERENCE = /&(?:#\d+;?|#x[\da-f]+;?|[a-z][\da-z]*;)/gi;

/** What a browser shows for a character reference: a numeric one by its code point. */
function decodeReference(reference: string): string {
  const numeric = /^&#(?:x([\da-f]+)|(\d+));?$/i.exec(reference);
  if (numeric === null) return decodeJsx(`<>${reference}</>`);
  const point = numeric[1] === undefined ? Number(numeric[2]) : Number.parseInt(numeric[1], 16);
  return point <= 0x10ffff ? String.fromCodePoint(point) : "\ufffd";
}

// A page's inline script, whose strings show once it runs: escapes ("T\u0033") resolved, not
// character references. Its tag ends at the first ">" outside a quoted attribute value.
const INLINE_SCRIPT = /<script\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/script\s*>/gi;

/**
 * A page, once renamed as written, as it shows: inline scripts' strings with escapes resolved, the
 * rest with character references decoded. It runs no code and renders no styles, so a "T3" a script
 * builds ("T" + "3"), `innerHTML` re-parses or a stylesheet escapes (`"T\33"`) is beyond it.
 */
const pageShown = (path: string, renamed: string): string =>
  renamed
    .split(INLINE_SCRIPT)
    .map((part, index) =>
      index % 2 === 1
        ? stringsIn(path, part)
            .map(({ text }) => text)
            .join(" ")
        : part.replaceAll(CHARACTER_REFERENCE, decodeReference),
    )
    .join("");

const stringsOf = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? [value]
    : value !== null && typeof value === "object"
      ? Object.values(value).flatMap(stringsOf)
      : [];

type Shown = { readonly at: string; readonly text: string };

/**
 * A source file's strings that say "T3", as they ship: escapes and JSX character references
 * resolved, so the raw text can't hide one ("T\u0033", "T&#51;").
 */
function stringsIn(path: string, source: string): ReadonlyArray<Shown> {
  const strings: Array<Shown> = [];
  // JavaScript is read as JSX, as the mobile build reads it; in TypeScript, `<T>x` is a cast.
  const kind = path.endsWith("x")
    ? ts.ScriptKind.TSX
    : /\.[cm]?js$/.test(path)
      ? ts.ScriptKind.JSX
      : ts.ScriptKind.TS;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind);
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
      const text = EMBEDDED_CODE.has(path)
        ? node.text.replaceAll(/^[ \t]*\/\/.*$/gm, "")
        : !node.getText().includes("&")
          ? node.text
          : ts.isJsxText(node)
            ? decodeJsx(`<>${node.getText()}</>`)
            : ts.isJsxAttribute(node.parent)
              ? decodeJsx(`<a b=${node.getText()} />`)
              : node.text;
      const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      if (text.includes("T3")) strings.push({ at: `${path}:${line}`, text });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return strings;
}

function shippedStrings(): ReadonlyArray<Shown> {
  const strings: Array<Shown> = [];
  for (const path of NodeFS.globSync(SHIPPED, { cwd: ROOT })) {
    if (NOT_SHIPPED.test(path) || UNCHECKED.has(path)) continue;
    strings.push(...stringsIn(path, read(path)));
  }
  for (const path of NodeFS.globSync(PAGES, { cwd: ROOT }))
    strings.push({ at: path, text: read(path) });
  const desktop: { productName?: string } = JSON.parse(read(DESKTOP_PACKAGE));
  if (desktop.productName) strings.push({ at: DESKTOP_PACKAGE, text: desktop.productName });
  const bundle: { files: ReadonlyArray<string> } = JSON.parse(read(GNOME_BUNDLE));
  for (const name of bundle.files.filter((file) => file.endsWith(".json"))) {
    const path = NodePath.posix.join(NodePath.posix.dirname(GNOME_BUNDLE), name);
    const metadata: unknown = JSON.parse(read(path));
    for (const text of stringsOf(metadata)) strings.push({ at: path, text });
  }
  return strings;
}

/** Shipped text as it shows, if it still says "T3" other than for a kept name. */
function shorthandLeft(at: string, text: string): string | undefined {
  const asWritten = at.startsWith(NOT_RENAMED);
  const renamed = asWritten ? text : rebrandText(text);
  // A page is renamed as written, so a "T3" spelt with a reference or an escape shows only once read.
  const decoded = isPage(at) ? pageShown(at, renamed) : renamed;
  // JSX and wrapped text break lines where a page shows a space; a no-break space stays.
  const shown = decoded.replaceAll(/[ \t\r\n]+/g, " ");
  const left = shown.replaceAll(KEPT_T3_NAME, "").replaceAll(STYLESHEET_COMMENT, "");
  // Upstream's full name stays with a no-break space; text with no rename pass credits it as written.
  // Text with no rename pass credits upstream's full name as written.
  const upstreamName = asWritten
    ? new RegExp(String.raw`${SAYS_T3.source}(?![\u00a0 ]Code\b)`)
    : RENAMED_SAYS_T3;
  return upstreamName.test(left) ? shown : undefined;
}

it("leaves no shorthand T3 in shipped text but T3 Tools' services and code", () => {
  const left = shippedStrings().flatMap(({ at, text }) => {
    const shown = shorthandLeft(at, text);
    return shown === undefined ? [] : [`${at}: ${shown}`];
  });
  expect(left).toEqual([]);
});

it("reads a string's text as it ships, escapes and character references resolved", () => {
  expect(stringsIn("apps/web/src/a.ts", String.raw`const notice = "T\u0033 is ready";`)).toEqual([
    { at: "apps/web/src/a.ts:1", text: "T3 is ready" },
  ]);
  for (const path of ["apps/mobile/src/a.js", "apps/mobile/src/a.jsx", "apps/web/src/a.cjs"]) {
    expect(stringsIn(path, "export const a = () => <p>T3 is ready</p>;")).toEqual([
      { at: `${path}:1`, text: "T3 is ready" },
    ]);
  }
  expect(
    stringsIn(
      "apps/web/src/a.tsx",
      'const a = <p>T&#51; is ready</p>, b = <p title="T&#x33; thread">T&#x33; is</p>;',
    ),
  ).toEqual([
    { at: "apps/web/src/a.tsx:1", text: "T3 is ready" },
    { at: "apps/web/src/a.tsx:1", text: "T3 thread" },
    { at: "apps/web/src/a.tsx:1", text: "T3 is" },
  ]);
  expect(
    shorthandLeft("apps/web/index.html", "<title>T&#51; thread &amp; T&#x33;&nbsp;Code</title>"),
  ).toBe("<title>T3 thread & T3\u00a0Code</title>");
  expect(
    shorthandLeft("apps/web/index.html", "Restart the T&#51 server, T&#x33 thread, T&#X33; home"),
  ).toBe("Restart the T3 server, T3 thread, T3 home");
  expect(
    shorthandLeft(
      "apps/web/index.html",
      String.raw`<p>T&#51;</p><script>const a = "T\u0033 thread", b = "&#51;";</script>`,
    ),
  ).toBe("<p>T3</p>T3 thread");
  expect(
    shorthandLeft(
      "apps/web/index.html",
      String.raw`<script data-note="1 > 0">window.notice = "T\u0033 thread";</script>`,
    ),
  ).toBe("T3 thread");
});

it("takes upstream's full name with a plain space only in text that ships as written", () => {
  expect(shorthandLeft("apps/web/src/a.ts", "Learn about T3\nCode")).toBe("Learn about T3 Code");
  expect(shorthandLeft("apps/web/src/a.ts", "Based on T3\u00a0Code")).toBeUndefined();
  expect(shorthandLeft(`${NOT_RENAMED}metadata.json`, "A fork of T3 Code")).toBeUndefined();
  expect(shorthandLeft("apps/web/src/a.ts", "Restart your T3s")).toBe("Restart your T3s");
  expect(shorthandLeft("apps/web/src/a.ts", "window.T3DeviceStream, T3CODE_HOME")).toBeUndefined();
  expect(shorthandLeft(`${NOT_RENAMED}extension.js`, "Restart the T3 server")).toBe(
    "Restart the T3 server",
  );
});

const CATALOGS = ["web", "mobile", "desktop"].map((app) =>
  NodePath.join(ROOT, `apps/${app}/src/i18n/translations`),
);
const readCatalog = (directory: string, file: string): Record<string, unknown> =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(directory, file), "utf8"));

it("finds no message naming the app by the shorthand beside a T3 that stays", () => {
  // Such a message's translations keep "T3" for the app too: it needs a decision from the owner.
  for (const directory of CATALOGS) {
    expect(mixedShorthandMessages(readCatalog(directory, "en.json"))).toEqual([]);
  }
});

/**
 * Messages whose English names the app by a listed phrase but whose renamed translation still
 * shows "T3": it says "T3" more often than its English names the app, so it needs a new translation
 * or the owner's decision.
 */
function translationsLeft(
  english: Readonly<Record<string, unknown>>,
  catalog: Readonly<Record<string, unknown>>,
): string[] {
  const mixed = new Set(mixedShorthandMessages(english));
  const renamed = rebrandCatalog(catalog, english);
  return Object.keys(english).filter(
    (key) =>
      key in catalog &&
      !mixed.has(key) &&
      stringsOf(english[key]).some((text) => text.search(SHORTHAND) !== -1) &&
      stringsOf(renamed[key]).some((text) => RENAMED_SAYS_T3.test(text)),
  );
}

it("leaves no translation calling the app T3 where its English uses a listed phrase", () => {
  const left = CATALOGS.flatMap((directory) => {
    const english = readCatalog(directory, "en.json");
    return NodeFS.readdirSync(directory)
      .filter((file) => file !== "en.json")
      .flatMap((file) =>
        translationsLeft(english, readCatalog(directory, file)).map(
          (key) => `${directory}/${file}: ${key}`,
        ),
      );
  });
  expect(left).toEqual([]);
});

it("takes upstream's full name with a no-break space in a translation, and nothing else", () => {
  const english = { attribution: "Create T3 threads", other: "Restart the T3 server" };
  expect(
    translationsLeft(english, {
      attribution: "T3-Threads, auf Basis von T3\u00a0Code",
      other: "Starte die T3s neu, T3-Server",
    }),
  ).toEqual(["other"]);
});

it("keeps every kept T3 in the shipped translations", () => {
  const changed = CATALOGS.flatMap((directory) => {
    const english = readCatalog(directory, "en.json");
    return NodeFS.readdirSync(directory)
      .filter((file) => file !== "en.json")
      .flatMap((file) => {
        const catalog = readCatalog(directory, file);
        const renamed = rebrandCatalog(catalog, english);
        const kept = (value: unknown) =>
          stringsOf(value).flatMap((text) => text.match(KEPT_T3_STEM) ?? []);
        return Object.keys(catalog)
          .filter((key) => kept(renamed[key]).join() !== kept(catalog[key]).join())
          .map((key) => `${directory}/${file}: ${key}`);
      });
  });
  expect(changed).toEqual([]);
});

it("takes only whole kept names for kept", () => {
  expect("T3 Toolshed, T3 Chatty, T3 Tools, T3 Connect's".replaceAll(KEPT_T3_NAME, "")).toBe(
    "T3 Toolshed, T3 Chatty, , 's",
  );
});
