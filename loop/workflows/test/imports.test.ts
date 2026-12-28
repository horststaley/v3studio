// The loop's files run from a server's own folder, which has no packages beside it: what they use
// of `effect` comes as globals. The tests run where the packages are, so only this one sees a slip.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";

const loop = NodePath.join(import.meta.dirname, "..");
const files = [
  "ticket.ts",
  ...NodeFS.readdirSync(NodePath.join(loop, "lib")).map((name) => `lib/${name}`),
].filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"));

it.each(files)("%s loads no package", (name) => {
  // As Node loads it: without the imports of types.
  const code = NodeModule.stripTypeScriptTypes(
    NodeFS.readFileSync(NodePath.join(loop, name), "utf8"),
  );
  const loads = [...code.matchAll(/^(?:import\b|export\b|\}).*?"([^"]+)";$/gm)]
    .filter(([line]) => /\bfrom "|^import "/.test(line))
    .map(([, from]) => from);
  expect(loads.filter((from) => !/^(?:\.{1,2}\/|node:)/.test(from ?? ""))).toEqual([]);
});
