import {
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
} from "@t3tools/contracts/agentTools";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { formatAgentSourcesCompact, isAgentMcpServerInT3 } from "./toolsSettings.ts";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (
  name: string,
  serverTransport: AgentMcpServer["transport"] = transport,
): AgentMcpServer => ({
  name,
  transport: serverTransport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});
const saved: McpServerConfig = { enabled: true, transport };

describe("formatAgentSourcesCompact", () => {
  it("counts an agent's projects, each once, and names none", () => {
    const from = (agent: string, project?: string) => ({
      agent,
      driver: ProviderDriverKind.make("claudeAgent"),
      file: "/demo/config.json",
      ...(project === undefined ? {} : { project }),
    });
    const said = (...sources: ReadonlyArray<ReturnType<typeof from>>) =>
      formatAgentSourcesCompact(sources, mSource);
    expect(said(from("Claude"))).toBe("Claude");
    expect(said(from("Claude"), from("Claude", "/demo/a"))).toBe("Claude, in 1 project");
    expect(
      said(
        from("Claude", "/demo/a"),
        from("Claude", "/demo/b"),
        from("Claude", "/demo/a"),
        from("Codex"),
      ),
    ).toBe("Claude, in 2 projects · Codex");
  });
});

describe("isAgentMcpServerInT3", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["t3-code", new Set(["t3-code-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInT3(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInT3(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });

  it("pairs each variable once, ignoring case only in HTTP header names", () => {
    type Variable = { name: string; value: string; sensitive: boolean };
    const http = (headers: ReadonlyArray<Variable>) => ({
      type: "http" as const,
      url: transport.url,
      headers,
    });
    const stdio = (env: ReadonlyArray<Variable>) => ({
      type: "stdio" as const,
      command: "node",
      args: [],
      env,
    });
    const v = (name: string, value: string, sensitive = false) => ({ name, value, sensitive });
    const cases = [
      [
        http([v("Authorization", "", true), v("X-Key", "${KEY}")]),
        http([v("authorization", "", true), v("x-key", "${KEY}")]),
        true,
      ],
      [http([v("X-Key", "${KEY}")]), http([v("x-key", "${OTHER}")]), false],
      [http([v("X", "one"), v("x", "one")]), http([v("x", "one"), v("X", "two")]), false],
      [http([v("X", "", true), v("x", "two")]), http([v("X", "one"), v("x", "two")]), true],
      [stdio([v("API_KEY", "${API_KEY}")]), stdio([v("api_key", "${API_KEY}")]), false],
    ] as const;
    for (const [found, own, expected] of cases) {
      expect(
        isAgentMcpServerInT3(agentServer("s", found), { s: { enabled: true, transport: own } }),
      ).toBe(expected);
    }
  });
});
