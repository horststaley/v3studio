// oxlint-disable effecttsgo/node-builtin-import -- The plugin reads catalogs with node:fs; the test sets them up the same way.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { Rolldown } from "vite-plus/pack";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { rebrandPlugin } from "./brand.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("rebrandPlugin", () => {
  const plugin = rebrandPlugin();

  const bundle = async (source: string) => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-rebrand-"));
    directories.push(directory);
    const input = NodePath.join(directory, "input.js");
    NodeFS.writeFileSync(input, source);
    const { output } = await Rolldown.build({
      input,
      write: false,
      output: { sourcemap: true },
      plugins: [plugin],
    });
    return output[0];
  };

  it("renames the product in chunks and maps the result", async () => {
    const chunk = await bundle('console.log("T3 Code", "T3\u00a0Code");');
    // Rolldown writes the no-break space as an escape, which the rename never matches.
    expect(chunk.code).toContain('console.log("V3 Studio", "T3\\xA0Code");');
    expect(chunk.map?.mappings).not.toBe("");
  });

  it("renames upstream's command in strings and template text, never in identifiers", async () => {
    const chunk = await bundle(
      [
        "const t3 = (value) => value;",
        'console.log(t3("Run `t3 up`, or npx t3@latest"), `run t3.exe ${t3(1)} t3`);',
        'console.log("t3", "t3.", "t3.json", "t3-thread://x", "refs/t3/a", "t3code", { t3: 1 });',
        `console.log("tab\\t3", "f(t3)", "${"AAAA/t3+".repeat(10)}", "Run\\nt3 up");`,
      ].join("\n"),
    );
    expect(chunk.code).toContain('t3("Run `v3studio up`, or npx v3studio@latest")');
    expect(chunk.code).toContain("`run v3studio.exe ${t3(1)} v3studio`");
    expect(chunk.code).toContain(
      '"t3", "t3.", "t3.json", "t3-thread://x", "refs/t3/a", "t3code", { t3: 1 }',
    );
    // A tab before `3`, code inside a string and encoded data stay as they were.
    expect(chunk.code).toContain('3", "f(t3)", "AAAA/t3+AAAA');
    expect(chunk.code).not.toContain("v3studio+");
    expect(chunk.code).toContain('"Run\\nv3studio up"');
  });

  it("renames the app's shorthand in listed phrases, never bare T3 or code", async () => {
    const chunk = await bundle(
      [
        "const T3 = { workflow: (name) => name };",
        'console.log(T3.workflow("Create T3 threads"), `T3\'s browser ${T3.workflow("x")} on the T3 server`);',
        'console.log("T3", "Sign in to T3 Connect", "T3-Head-Moved-At", "Call T3.workflow(…)");',
      ].join("\n"),
    );
    expect(chunk.code).toContain('T3.workflow("Create V3 Studio threads")');
    expect(chunk.code).toContain(
      '`V3 Studio\'s browser ${T3.workflow("x")} on the V3 Studio server`',
    );
    expect(chunk.code).toContain(
      '"T3", "Sign in to T3 Connect", "T3-Head-Moved-At", "Call T3.workflow(…)"',
    );
  });

  it("leaves the brand module's own phrase list working once bundled", async () => {
    const brand = NodeURL.fileURLToPath(
      new URL("../../packages/shared/src/brand.ts", import.meta.url),
    );
    const chunk = await bundle(`export { rebrandText } from ${JSON.stringify(brand)};`);
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-rebrand-"));
    directories.push(directory);
    const output = NodePath.join(directory, "brand.mjs");
    NodeFS.writeFileSync(output, chunk.code.replace(/\/\/# sourceMappingURL=.*$/m, ""));
    const bundled: { rebrandText: (text: string) => string } = await import(
      NodeURL.pathToFileURL(output).href
    );
    expect(bundled.rebrandText("Create T3 threads")).toBe("Create V3 Studio threads");
  });

  it("renames a bare t3 only as an element's child", async () => {
    const chunk = await bundle(
      'const jsx = (type, props) => [type, props];\nconsole.log(jsx("code", { children: "t3" }), { owner: "t3" });',
    );
    expect(chunk.code).toContain('jsx("code", { children: "v3studio" })');
    expect(chunk.code).toContain('{ owner: "t3" }');
  });

  it("leaves chunks without either name alone", () => {
    expect(plugin.renderChunk.call({ parse: () => ({}) } as never, "const a = 1;")).toBeNull();
  });

  it("renames the product in the page shell", () => {
    expect(plugin.transformIndexHtml.handler("<title>T3 Code (Beta)</title>")).toBe(
      "<title>V3 Studio (Beta)</title>",
    );
  });

  it("rebrands locale catalogs and leaves English and other modules to the chunk pass", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-rebrand-"));
    directories.push(directory);
    const translations = NodePath.join(directory, "i18n", "translations");
    NodeFS.mkdirSync(translations, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(translations, "en.json"), '{"a":"Open T3 Code"}');

    const german = plugin.transform(
      '{"a":"T3 Code öffnen"}',
      NodePath.join(translations, "de.json"),
    );
    expect(german?.moduleType).toBe("json");
    expect(JSON.parse(german?.code ?? "{}").a).toBe("V3 Studio öffnen");
    expect(plugin.transform('{"a":"Open T3 Code"}', NodePath.join(translations, "en.json"))).toBe(
      null,
    );
    expect(plugin.transform('export const a = "T3 Code";', "/src/a.ts")).toBeNull();
  });
});
