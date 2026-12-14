import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import { expect, it } from "vite-plus/test";

import {
  BARE_ID,
  CLI_NAME,
  ENCODED,
  NOT_COMMAND,
  PRODUCT_NAME,
  SHORTHAND,
  UPSTREAM_COMMAND,
  UPSTREAM_NAME,
  UPSTREAM_SHORTHAND,
} from "../../packages/shared/src/brand.ts";

const requireHere = NodeModule.createRequire(__filename);
const babel: {
  transformSync: (code: string, options: Record<string, unknown>) => { code?: string } | null;
} = requireHere("@babel/core");
const rebrand: unknown = requireHere("./babelRebrand.js");

const transform = (code: string) =>
  babel.transformSync(code, {
    babelrc: false,
    configFile: false,
    filename: "sample.tsx",
    parserOpts: { plugins: ["jsx", "typescript"] },
    plugins: [rebrand],
  })?.code ?? "";

it("renames the product in strings, templates and JSX text", () => {
  const out = transform(
    'const a = "Open T3 Code"; const b = `T3 Code ${a}`; const c = <T>Welcome to T3 Code</T>;',
  );
  expect(out).toContain('"Open V3 Studio"');
  expect(out).toContain("`V3 Studio ${a}`");
  expect(out).toContain("Welcome to V3 Studio");
  expect(out).not.toContain("T3 Code");
});

it("keeps upstream's name where it is written with a no-break space", () => {
  expect(transform('const a = "T3\\u00a0Code";')).toContain("T3\\u00a0Code");
});

it("renames upstream's command in text but keeps ids", () => {
  const out = transform(
    'const a = "Run `t3 up`"; const b = "t3"; const c = <T>Run t3 pair, or <code>t3</code></T>; const d = `tab\\t3 ${a}`;',
  );
  expect(out).toContain('"Run `v3studio up`"');
  expect(out).toContain('"t3"');
  expect(out).toContain("Run v3studio pair, or <code>v3studio</code>");
  expect(out).toContain("`tab\\t3 ${a}`");
});

it("renames the shorthand in listed phrases but keeps T3 Tools' services and code", () => {
  const out = transform(
    'const a = "Create T3 threads"; const b = `${a} T3\'s browser`; const c = <T>Sign in to T3 Connect</T>; const d = "T3.workflow";',
  );
  expect(out).toContain('"Create V3 Studio threads"');
  expect(out).toContain("`${a} V3 Studio's browser`");
  expect(out).toContain("Sign in to T3 Connect");
  expect(out).toContain('"T3.workflow"');
});

it("leaves the shared brand module's own phrase list as it is", () => {
  const source = NodeFS.readFileSync(
    new URL("../../packages/shared/src/brand.ts", import.meta.url),
    "utf8",
  );
  const out = transform(source);
  for (const phrase of UPSTREAM_SHORTHAND) expect(out).toContain(JSON.stringify(phrase));
  expect(out).not.toContain("V3 Studio thread");
});

it("makes the same swaps as the shared brand module", () => {
  const { swaps } = rebrand as { swaps: Record<string, unknown> };
  expect(swaps).toEqual({
    UPSTREAM_NAME,
    PRODUCT_NAME,
    UPSTREAM_COMMAND,
    ENCODED,
    BARE_ID,
    NOT_COMMAND,
    CLI_NAME,
    UPSTREAM_SHORTHAND,
    SHORTHAND,
  });
});
