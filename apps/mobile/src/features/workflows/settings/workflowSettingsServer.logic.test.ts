import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  pickWorkflowSettingsServer,
  workflowSettingsServers,
} from "./workflowSettingsServer.logic";

const [a, b, c] = ["a", "b", "c"].map((id) => EnvironmentId.make(id)) as [
  EnvironmentId,
  EnvironmentId,
  EnvironmentId,
];
const servers = [a, b].map((environmentId) => ({ environmentId }));

describe("the server workflow settings open on", () => {
  it.each([
    ["the one chosen in the filter, over the last used", new Set([b]), a, b],
    ["the last used of several chosen", new Set([a, b]), b, b],
    ["the last used when the chosen one has workflows off", new Set([c]), b, b],
    ["the last used when none is chosen", null, b, b],
    ["the first when the last used is gone", null, c, a],
    ["the first when none was used", null, undefined, a],
  ])("is %s", (_, chosen, lastUsed, expected) => {
    expect(pickWorkflowSettingsServer(servers, chosen, lastUsed)).toBe(expected);
  });

  it("is a connected one with workflows on, or an offline one when that is all there is", () => {
    const server = (environmentId: EnvironmentId, phase: string, workflowsEnabled: boolean) =>
      ({
        environmentId,
        entry: { enabled: true },
        connection: { phase },
        serverConfig: { settings: { workflowsEnabled } },
      }) as unknown as Parameters<typeof workflowSettingsServers>[0][number];
    const offline = server(a, "offline", true);
    const off = server(b, "connected", false);
    const connected = server(c, "connected", true);
    expect(workflowSettingsServers([offline, off, connected])).toEqual([connected]);
    expect(workflowSettingsServers([offline, off])).toEqual([offline]);
    expect(workflowSettingsServers([off])).toEqual([]);
  });
});
