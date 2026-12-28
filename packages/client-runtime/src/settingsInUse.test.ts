import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import {
  type SourceControlProviderDiscoveryItem,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { isAgentInUse, isSourceControlHostInUse, splitByUse } from "./settingsInUse.ts";
import {
  sourceControlHostSetup,
  sourceControlHostStatus,
  sourceControlToolVersion,
} from "./sourceControlClients.ts";

const host = (
  kind: string,
  item: Partial<SourceControlProviderDiscoveryItem> = {},
  auth: Partial<SourceControlProviderDiscoveryItem["auth"]> = {},
): SourceControlProviderDiscoveryItem => ({
  kind: SourceControlProviderKind.make(kind),
  label: kind,
  status: "available",
  version: Option.none(),
  installHint: `Install ${kind}.`,
  detail: Option.none(),
  auth: {
    status: "unauthenticated",
    account: Option.none(),
    host: Option.none(),
    detail: Option.none(),
    ...auth,
  },
  ...item,
});

describe("splitByUse", () => {
  it("keeps the order of both parts", () => {
    expect(splitByUse([1, 2, 3, 4], (n) => n % 2 === 0)).toEqual({ shown: [2, 4], more: [1, 3] });
  });

  it("keeps the list whole when nothing is in use", () => {
    expect(splitByUse(["a", "b"], () => false)).toEqual({ shown: ["a", "b"], more: [] });
  });
});

describe("isSourceControlHostInUse", () => {
  const inUse = (
    item: SourceControlProviderDiscoveryItem,
    settings: Partial<ServerSettings> = {},
    projects: ReadonlyArray<string> = [],
  ) =>
    isSourceControlHostInUse(
      item,
      { ...DEFAULT_SERVER_SETTINGS, ...settings },
      new Set<string | undefined>(projects),
    );

  it("leaves out a host nobody set up, installed or not", () => {
    expect(inUse(host("gitlab", { status: "missing" }))).toBe(false);
    expect(inUse(host("gitlab"))).toBe(false);
  });

  it("counts a sign-in, one that can't be checked, and one that is turned off", () => {
    expect(inUse(host("gitlab", {}, { status: "authenticated" }))).toBe(true);
    expect(inUse(host("bitbucket", {}, { status: "unknown" }))).toBe(true);
    const accounts = [
      { host: "gitlab.com", account: "maya", active: true, authenticated: false },
    ] as unknown as NonNullable<SourceControlProviderDiscoveryItem["auth"]["accounts"]>;
    expect(inUse(host("gitlab", {}, { accounts }))).toBe(true);
  });

  it("counts a host turned on for new projects, and GitHub until it is turned off", () => {
    const missing = { status: "missing" } as const;
    expect(
      inUse(host("gitlab", missing), {
        offeredSourceControlProviders: { [SourceControlProviderKind.make("gitlab")]: true },
      }),
    ).toBe(true);
    expect(inUse(host("github", missing))).toBe(true);
    expect(
      inUse(host("github", missing), {
        offeredSourceControlProviders: { [SourceControlProviderKind.make("github")]: false },
      }),
    ).toBe(false);
  });

  it("counts a saved token, and not one that was removed", () => {
    const saved = (tokens: Record<string, string>) => ({
      sourceControlHosts: { gitlab: { tokens, hosts: {} } },
    });
    expect(inUse(host("gitlab"), saved({ "gitlab.com": "made-up" }))).toBe(true);
    expect(inUse(host("gitlab"), saved({ "gitlab.com": "" }))).toBe(false);
  });

  it("counts a host one of the projects lives on, also one this build doesn't know", () => {
    expect(inUse(host("a-new-forge", { status: "missing" }), {}, ["a-new-forge"])).toBe(true);
  });
});

describe("a host's lines", () => {
  const missing = host("gitlab", { status: "missing" });
  const signedOut = host("gitlab", { executable: "glab" });
  const signedIn = host("gitlab", {}, { status: "authenticated", account: Option.some("maya") });
  const unchecked = host("gitlab", {}, { status: "unknown" });

  it("says how it stands in one short line", () => {
    expect(
      [missing, signedOut, signedIn, unchecked].map((item) => sourceControlHostStatus(item)),
    ).toEqual([
      "Not set up on this server",
      "Not signed in",
      "Signed in as maya",
      "Couldn't check the sign-in",
    ]);
  });

  it("keeps what to do about it for the opened host", () => {
    expect(sourceControlHostSetup(missing)).toBe("Install gitlab.");
    expect(sourceControlHostSetup(signedOut)).toContain("glab");
    expect(sourceControlHostSetup(signedIn)).toBeNull();
  });

  it("names a command without its Markdown marks", () => {
    const item = host("gitlab", { status: "missing", installHint: "Run `brew install glab`." });
    expect(sourceControlHostSetup(item)).toBe("Run brew install glab.");
  });

  it.each([
    ["gh version 2.45.0 (2025-07-18 Ubuntu 2.45.0-1ubuntu0.3)", "2.45.0"],
    ["git version 2.53.0", "2.53.0"],
    ["nightly", "nightly"],
  ])("shortens %s to %s", (version, short) => {
    expect(sourceControlToolVersion(host("github", { version: Option.some(version) }))).toBe(short);
  });
});

describe("isAgentInUse", () => {
  const codex = ProviderDriverKind.make("codex");
  const opencode = ProviderDriverKind.make("opencode");
  const snapshot = (provider: Partial<ServerProvider>, auth = "unknown") =>
    ({
      installed: true,
      status: "ready",
      ...provider,
      auth: { status: auth },
    }) as unknown as ServerProvider;
  const inUse = (
    driver: ProviderDriverKind,
    enabled: boolean,
    provider: ServerProvider | undefined,
    {
      saved,
      id = driver,
      settings,
    }: {
      readonly saved?: Partial<ProviderInstanceConfig>;
      readonly id?: string;
      readonly settings?: Partial<ServerSettings>;
    } = {},
  ) => {
    const instanceId = ProviderInstanceId.make(id);
    return isAgentInUse({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        ...(saved ? { providerInstances: { [instanceId]: { driver, ...saved } } } : {}),
        ...settings,
      },
      instanceId,
      driver,
      provider,
      enabled,
    });
  };
  const missing = snapshot({ installed: false, status: "error" });

  it("counts an agent that starts on only once it is installed", () => {
    expect(inUse(codex, true, snapshot({}))).toBe(true);
    expect(inUse(codex, true, missing)).toBe(false);
    expect(inUse(codex, true, missing, { saved: { usageAccess: "denied" } })).toBe(false);
  });

  it("counts an agent someone turned on, installed or not", () => {
    expect(inUse(codex, true, missing, { saved: { enabled: true } })).toBe(true);
    expect(inUse(codex, true, missing, { saved: { config: { enabled: true } } })).toBe(true);
    expect(inUse(codex, true, missing, { id: "codex_work", saved: {} })).toBe(true);
    expect(inUse(opencode, true, missing)).toBe(true);
  });

  it("counts one that isn't checked yet", () => {
    expect(inUse(codex, true, undefined)).toBe(true);
    expect(inUse(codex, true, snapshot({ installed: false, status: "warning" }))).toBe(true);
  });

  it("leaves out one that is off, unless it is signed in or on for a project", () => {
    expect(inUse(opencode, false, snapshot({}))).toBe(false);
    expect(inUse(opencode, false, snapshot({}, "authenticated"))).toBe(true);
    expect(
      inUse(opencode, false, missing, {
        settings: {
          projectSettingsOverrides: {
            [ProjectId.make("garden")]: {
              providerInstances: { [ProviderInstanceId.make("opencode")]: { enabled: true } },
            },
          },
        } as unknown as Partial<ServerSettings>,
      }),
    ).toBe(true);
  });
});
