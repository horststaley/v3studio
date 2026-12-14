#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Fails when telemetry or an outbound connection t3-lite removed comes back, or when shipped source names a host
// the inventory doesn't list. See docs/operations/06_upstream-sync-privacy-review.md.
//
//   node scripts/privacy-check.ts                    check the working tree
//   node scripts/privacy-check.ts --bundles <dir>... also scan built output for denylisted hosts
//   node scripts/privacy-check.ts --since <ref>      check, then print the review report for <ref>..the working tree
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  checkGuards,
  checkInventory,
  formatFinding,
  scanBundle,
  type SourceTree,
} from "./lib/privacy-check.ts";
import { syncReport } from "./lib/privacy-report.ts";

const root = NodePath.resolve(import.meta.dirname, "..");

function git(args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 1024,
  });
}

function readText(path: string): string | undefined {
  let bytes: Buffer;
  try {
    bytes = NodeFS.readFileSync(path);
  } catch {
    return undefined;
  }
  return bytes.includes(0) ? undefined : bytes.toString("utf8");
}

function workingTree(): SourceTree {
  const paths = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    .split("\0")
    .filter((path) => path !== "" && NodeFS.existsSync(NodePath.join(root, path)));
  return { paths, read: (path) => readText(NodePath.join(root, path)) };
}

function* bundleFiles(dir: string): Generator<{ path: string; text: string }> {
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !/\.(c?m?js|html|css|json)$/.test(entry.name)) continue;
    const path = NodePath.join(entry.parentPath, entry.name);
    const text = readText(path);
    if (text !== undefined) yield { path: NodePath.relative(root, path), text };
  }
}

const args = process.argv.slice(2);
let since: string | undefined;
const bundles: Array<string> = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--since" && args[i + 1] !== undefined) since = args[++i];
  else if (arg === "--bundles")
    while (args[i + 1] !== undefined && !args[i + 1]!.startsWith("--")) bundles.push(args[++i]!);
  else {
    console.error(
      `Unknown argument: ${arg}\nUsage: privacy-check.ts [--since <ref>] [--bundles <dir>...]`,
    );
    process.exit(2);
  }
}

const tree = workingTree();
const findings = [...checkGuards(tree), ...checkInventory(tree)];
for (const dir of bundles) {
  const absolute = NodePath.resolve(root, dir);
  if (!NodeFS.existsSync(absolute)) {
    findings.push({ audit: "bundles", message: "no built output here: build first", path: dir });
    continue;
  }
  findings.push(...scanBundle(bundleFiles(absolute)));
}

if (since !== undefined) {
  process.stdout.write(syncReport({ root, since, tree, git }));
}

if (findings.length > 0) {
  console.error(`\n${findings.length} privacy check finding(s):`);
  for (const finding of findings) console.error(`  ${formatFinding(finding)}`);
  console.error(
    "\nEach id is an entry in docs/privacy/outbound-connections.md. Remove what came back, or, for a new host,\n" +
      "list it in docs/privacy/outbound-hosts.json; see docs/operations/06_upstream-sync-privacy-review.md.",
  );
  process.exitCode = 1;
} else {
  console.error(
    `Privacy checks passed: ${tree.paths.length} files${bundles.length > 0 ? `, bundles in ${bundles.join(", ")}` : ""}.`,
  );
}
