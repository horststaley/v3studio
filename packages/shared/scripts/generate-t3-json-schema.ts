#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot generator; synchronous Node APIs keep it small.
/**
 * Writes `schema/t3.schema.json`, the JSON Schema of a project's t3.json, from its contract.
 * `--check` writes nothing and fails when the committed file is out of step.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

import { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";

const OUTPUT = NodePath.join(import.meta.dirname, "..", "schema", "t3.schema.json");

const document = Schema.toJsonSchemaDocument(T3ProjectFile, { onExcessProperty: "error" });
const jsonSchema: Record<string, unknown> = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  ...document.schema,
};
if (document.definitions && Object.keys(document.definitions).length > 0) {
  jsonSchema.$defs = document.definitions;
}
const generated = `${JSON.stringify(jsonSchema, null, 2)}\n`;

if (process.argv.includes("--check")) {
  const committed = NodeFS.existsSync(OUTPUT) ? NodeFS.readFileSync(OUTPUT, "utf8") : null;
  if (committed !== generated) {
    console.error(
      `${NodePath.relative(process.cwd(), OUTPUT)} is out of date. Run: vp run --filter @t3tools/shared generate`,
    );
    process.exit(1);
  }
} else {
  NodeFS.mkdirSync(NodePath.dirname(OUTPUT), { recursive: true });
  NodeFS.writeFileSync(OUTPUT, generated);
}
