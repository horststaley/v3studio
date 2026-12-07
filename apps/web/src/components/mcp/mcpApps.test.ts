import { describe, expect, it } from "vite-plus/test";

import { MCP_APPS, mcpHandoffAction } from "./mcpApps";

const MCP_URL = "https://prod-a1.t3coderelay.com/mcp?x=1&y=two words";

describe("MCP app links", () => {
  it("fill in the product name and the encoded URL", () => {
    const opened = (id: string) => {
      const app = MCP_APPS.find((candidate) => candidate.id === id)!;
      return new URL(mcpHandoffAction(app, MCP_URL)!.link);
    };
    const poke = opened("poke");
    expect(poke.searchParams.get("name")).toBe("V3 Studio");
    expect(poke.searchParams.get("url")).toBe(MCP_URL);
    const claude = opened("claude");
    expect(claude.searchParams.get("connectorName")).toBe("V3 Studio");
    expect(claude.searchParams.get("connectorUrl")).toBe(MCP_URL);
  });

  // A T3 Code connector already set up under `t3code` must stay T3 Code's.
  it("name their command-line connector after this app, not T3 Code", () => {
    for (const id of ["openclaw", "hermes-agent"]) {
      const app = MCP_APPS.find((candidate) => candidate.id === id)!;
      if (app.handoff.kind !== "commands") throw new Error(`${id} has no commands`);
      const commands = app.handoff.commands(MCP_URL).join("\n");
      expect(commands).toContain("mcp add v3studio ");
      expect(commands).not.toMatch(/\bt3code\b/);
      for (const step of app.steps) expect(step).not.toMatch(/\bt3code\b/);
    }
  });
});
