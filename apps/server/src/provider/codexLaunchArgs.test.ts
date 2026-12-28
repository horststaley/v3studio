import * as NodeAssert from "node:assert/strict";

import { CodexSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { describe, it } from "vite-plus/test";

import {
  codexAnalyticsOffArgs,
  codexAppServerArgs,
  codexConfigSetsAnalytics,
  codexExecLaunchArgs,
  resolveCodexLaunchArgs,
} from "./codexLaunchArgs.ts";

const decodeCodexSettings = Schema.decodeUnknownSync(CodexSettings);

describe("codexAppServerArgs", () => {
  it.each([
    {
      name: "preserves escaped TOML quotes in config values",
      launchArgs: String.raw`--config model=\"gpt-6.1-sol\" --strict-config`,
      version: "0.167.0",
      expected: [
        "-c",
        "analytics.enabled=false",
        "--config",
        'model="gpt-6.1-sol"',
        "--strict-config",
      ],
    },
    {
      name: "lets launch args override the unload delay",
      launchArgs: "-c thread_unload_delay_secs=1800",
      expected: ["-c", "analytics.enabled=false", "-c", "thread_unload_delay_secs=1800"],
    },
    {
      name: "preserves an escaped trailing space in saved launch arguments",
      launchArgs: "--cloud-skills-snapshot /tmp/skills.json\\ ",
      expected: ["-c", "analytics.enabled=false", "--cloud-skills-snapshot", "/tmp/skills.json "],
    },
    {
      name: "drops unescaped Unicode padding around saved launch arguments",
      launchArgs: "\u00a0--strict-config\u00a0",
      version: "0.167.0",
      expected: ["-c", "analytics.enabled=false", "--strict-config"],
    },
    {
      name: "preserves an escaped trailing space in the environment override",
      launchArgs: "--strict-config",
      environment: { T3CODE_CODEX_LAUNCH_ARGS: "--cloud-skills-snapshot skills.json\\ " },
      expected: ["-c", "analytics.enabled=false", "--cloud-skills-snapshot", "skills.json "],
    },
    {
      name: "uses configured arguments when the environment override is blank",
      launchArgs: "--strict-config",
      environment: { T3CODE_CODEX_LAUNCH_ARGS: " \t " },
      version: "0.167.0",
      expected: ["-c", "analytics.enabled=false", "--strict-config"],
    },
  ])("asks Codex to unload unsubscribed threads immediately and $name", (row) => {
    const settings = decodeCodexSettings({ launchArgs: row.launchArgs });
    const launchArgs = resolveCodexLaunchArgs(settings.launchArgs, row.environment ?? {});
    NodeAssert.deepStrictEqual(codexAppServerArgs(launchArgs, row.version), [
      "app-server",
      "-c",
      "thread_unload_delay_secs=0",
      ...row.expected,
    ]);
  });
  it("turns Codex's analytics off unless the user's config.toml sets them", () => {
    NodeAssert.deepStrictEqual(codexAppServerArgs("", undefined, true), [
      "app-server",
      "-c",
      "thread_unload_delay_secs=0",
    ]);
    NodeAssert.deepStrictEqual(codexAnalyticsOffArgs([], false), ["-c", "analytics.enabled=false"]);
    NodeAssert.deepStrictEqual(codexAnalyticsOffArgs(["-c", "analytics.enabled=true"], false), []);
    NodeAssert.deepStrictEqual(
      codexAnalyticsOffArgs(["--config=analytics.enabled=true"], false),
      [],
    );
    // Codex reads analytics only at the top level, so a nested key doesn't count.
    for (const nested of [
      "profiles.work.analytics.enabled=true",
      'mcp_servers.docs.env={analytics="1"}',
      "profiles.work={analytics={enabled=true}}",
    ]) {
      NodeAssert.deepStrictEqual(codexAnalyticsOffArgs(["-c", nested], false), [
        "-c",
        "analytics.enabled=false",
      ]);
    }
  });

  it.each([
    ["[analytics]\nenabled = true\n", true],
    ["analytics.enabled = true\n", true],
    ["analytics = { enabled = true }\n", true],
    ["[profiles.work.analytics]\nenabled = false\n", false],
    ['[mcp_servers.docs.env]\nanalytics = "1"\n', false],
    ['model = "gpt-6.1-sol"\n# analytics.enabled = true\n', false],
    ['[otel]\nmetrics_exporter = "none"\n', false],
    ['model_instructions = """\nanalytics.enabled = true\n"""\n', false],
    ["model_instructions = '''\n[analytics]\n'''\n", false],
    ['a = """x\\"""\nanalytics = 1\n"""\n', false],
    ['a = """ends with a quote""""\nanalytics.enabled = true\n', true],
    ['a = "\\"\\"\\"" # """\nanalytics.enabled = true\n', true],
    ['a = """one line"""\n[analytics]\n', true],
    ['mcp_servers = {\n  analytics = { command = "npx" },\n}\n', false],
    ["x = [\n  {\n    analytics = 1\n  },\n]\n", false],
    ['x = [\n  "]",\n  [1, 2],\n]\nanalytics.enabled = true\n', true],
    ['x = { a = "{" }\nanalytics.enabled = true\n', true],
    ["[[servers]]\nname = 1\n[analytics]\n", true],
  ])("reads whether config.toml %j sets analytics", (configToml, expected) => {
    NodeAssert.equal(codexConfigSetsAnalytics(configToml), expected);
  });

  it.each(["0.153.0", null])(
    "keeps strict config on Codex %s without the unload delay key it rejects",
    (version) => {
      NodeAssert.deepStrictEqual(codexAppServerArgs("--strict-config", version), [
        "app-server",
        "-c",
        "analytics.enabled=false",
        "--strict-config",
      ]);
    },
  );
});

describe("codexExecLaunchArgs", () => {
  it("keeps shared codex flags and omits app-server-only flags", () => {
    NodeAssert.deepStrictEqual(
      codexExecLaunchArgs('--strict-config --enable foo --listen off --config model="gpt 5"'),
      ["--strict-config", "--enable", "foo", "--config", "model=gpt 5"],
    );
  });
});
