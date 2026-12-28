import { describe, expect, it } from "vite-plus/test";

import type { RootStackNavigation } from "../../lib/root-stack-reset";
import { closeProjectPages, settingsNavigationState } from "./settings-navigation";

const home = { key: "home", name: "Home" };
const settings = { key: "settings", name: "Settings" };

describe("settingsNavigationState", () => {
  const opened = (params?: object) => {
    const page = { key: "providers", name: "SettingsProviderAccounts", params };
    const state = settingsNavigationState(
      { routes: [home, settings, page] },
      "SettingsProviderAccounts",
      params,
    );
    return state.routes.at(-1);
  };

  it("keeps the open page when it is opened again", () => {
    expect(opened()).toHaveProperty("key", "providers");
  });

  it("opens the page anew when the same search leads to it again", () => {
    expect(opened({ find: "opencode" })).toEqual({
      name: "SettingsProviderAccounts",
      params: { find: "opencode" },
    });
  });
});

describe("closeProjectPages", () => {
  const project = (projectKey: string) => ({
    key: projectKey,
    name: "SettingsProjectDetail",
    params: { projectKey },
  });
  const left = (...pages: ReadonlyArray<object>) => {
    let names: string[] | undefined;
    const navigation = {
      dispatch: ({ payload }) => {
        names = payload?.routes.map((route) => ("key" in route && route.key) || route.name);
      },
      getParent: () => undefined,
      getState: () => ({ key: "root", index: 1, routes: [home, settings, ...pages] }) as never,
    } satisfies RootStackNavigation;
    closeProjectPages(navigation, "gone");
    return names;
  };

  it("closes a removed project's page, also under one opened on top", () => {
    expect(left(project("gone"))).toEqual(["home", "settings"]);
    expect(left(project("gone"), { key: "icon", name: "SettingsAbout" })).toEqual([
      "home",
      "settings",
      "icon",
    ]);
  });

  it("leaves another project's page open", () => {
    expect(left(project("kept"))).toBeUndefined();
  });
});
