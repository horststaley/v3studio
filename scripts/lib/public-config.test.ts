// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const CONNECT_SETTINGS = {
  T3CODE_RELAY_URL: "https://relay.example.test",
  VITE_T3CODE_RELAY_URL: "https://relay.example.test",
  T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test",
  VITE_CLERK_PUBLISHABLE_KEY: "pk_test",
  EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test",
  T3CODE_CLERK_JWT_TEMPLATE: "template",
  VITE_CLERK_JWT_TEMPLATE: "template",
  EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "template",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth",
  VITE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth",
  T3CODE_CLERK_PASSKEY_RP_DOMAINS: "clerk.example.test",
  EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID: "google",
};

describe("loadRepoEnv", () => {
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".env"), "T3CODE_HOST=root\nT3CODE_PORT=1\n");
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".env.local"), "T3CODE_HOST=local\n");

    expect(loadRepoEnv({ baseEnv: {}, repoRoot })).toMatchObject({
      T3CODE_HOST: "local",
      T3CODE_PORT: "1",
    });
    expect(loadRepoEnv({ baseEnv: { T3CODE_HOST: "ci" }, repoRoot }).T3CODE_HOST).toBe("ci");
  });

  it("gives builds none of T3 Connect's settings, wherever they are set", () => {
    const repoRoot = makeTemporaryDirectory();
    const lines = Object.entries(CONNECT_SETTINGS).map(([name, value]) => `${name}=${value}\n`);
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".env"), lines.join(""));
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".env.local"), lines.join(""));

    const env = loadRepoEnv({ baseEnv: { ...CONNECT_SETTINGS, T3CODE_HOST: "ci" }, repoRoot });

    expect(env).toEqual({ T3CODE_HOST: "ci" });
  });

  it("takes them out of the build's own environment too", () => {
    process.env.EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID = "google";
    process.env.T3CODE_RELAY_URL = "https://relay.example.test";

    loadRepoEnv({ baseEnv: {}, repoRoot: makeTemporaryDirectory() });

    expect(process.env.EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID).toBeUndefined();
    expect(process.env.T3CODE_RELAY_URL).toBeUndefined();
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
