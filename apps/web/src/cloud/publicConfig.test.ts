import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudBuildConfig, hasCloudPublicConfig } from "./publicConfig.ts";

const connectStart = vi.hoisted(() => ({ started: false }));
vi.mock("./connectStart", () => ({ isT3ConnectStarted: () => connectStart.started }));

afterEach(() => {
  connectStart.started = false;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudBuildConfig", () => {
  it("rejects an insecure relay URL", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "http://relay.example.test");

    expect(hasCloudBuildConfig()).toBe(false);
  });

  describe("browser origins", () => {
    beforeEach(() => {
      vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.example.com$")}`);
      vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
      vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    });

    it.each(["https://example.com", "https://nightly.app.example.com:443"])(
      "enables production auth on the configured root and subdomains: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudBuildConfig()).toBe(true);
      },
    );

    it.each(["http://localhost:3773", "https://machine.example.ts.net"])(
      "disables production auth on private browser origins: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudBuildConfig()).toBe(false);
      },
    );

    it("keeps production keys available in the Electron auth shell", () => {
      vi.stubGlobal("window", { location: new URL("file:///app/index.html"), desktopBridge: {} });

      expect(hasCloudBuildConfig()).toBe(true);
    });
  });
});

describe("hasCloudPublicConfig", () => {
  it("loads Clerk in the desktop app only once the user started T3 Connect there", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.example.com$")}`);
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    vi.stubGlobal("window", { location: new URL("file:///app/index.html"), desktopBridge: {} });

    expect(hasCloudBuildConfig()).toBe(true);
    expect(hasCloudPublicConfig()).toBe(false);
    connectStart.started = true;
    expect(hasCloudPublicConfig()).toBe(true);
  });
});
