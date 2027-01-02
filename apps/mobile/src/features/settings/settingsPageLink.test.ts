import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { StudioPage } from "@t3tools/contracts/studio";
import { parseSettingsPageHref, settingsPageHref } from "@t3tools/shared/settingsPageLinks";
import { expect, it, vi } from "vite-plus/test";

import type { RootStackNavigation } from "../../lib/root-stack-reset";
import { threadSelectionDeferral } from "../layout/deferred-navigation";
import { openSettingsPageLink } from "./settingsPageLink";

const environmentId = EnvironmentId.make("env-1");

/** The routes a link in a message leaves open, and the server Settings then shows. */
function open(href: string) {
  const link = parseSettingsPageHref(href);
  if (link === null) throw new Error(`Not a settings page: ${href}`);
  let routes: ReadonlyArray<unknown> = [];
  let shown: EnvironmentId | undefined;
  openSettingsPageLink(
    {
      dispatch: ({ payload }) => {
        routes = payload?.routes ?? [];
      },
      getParent: () => undefined,
      getState: () =>
        ({
          key: "root",
          index: 1,
          routes: [
            { key: "home", name: "Home" },
            { key: "chat", name: "Thread" },
          ],
        }) as never,
    } satisfies RootStackNavigation,
    link,
    (id) => {
      // Settings forgets its server while it is closed.
      if (routes.length > 0) shown = id;
    },
  );
  return () => ({ routes, shown });
}
const opened = (href: string) => open(href)();

it("opens every page the Studio chat links to, over the Settings list", () => {
  for (const page of StudioPage.literals) {
    const { routes, shown } = opened(settingsPageHref({ environmentId, page }));
    expect(routes.slice(0, 2)).toMatchObject([{ name: "Home" }, { name: "Settings" }]);
    expect(routes, page).toHaveLength(3);
    // These two are opened at the server itself.
    const own = page === "workflows" || page === "usage";
    expect(shown, page).toBe(own ? undefined : environmentId);
    if (own) expect(routes.at(-1), page).toMatchObject({ params: { environmentId } });
  }
});

it("shows the link's server when a Back that still runs holds the page up", async () => {
  threadSelectionDeferral.hold(true);
  const now = open(settingsPageHref({ environmentId, page: "threads" }));
  expect(now()).toEqual({ routes: [], shown: undefined });
  threadSelectionDeferral.hold(false);
  await vi.waitFor(() => expect(now().routes).toHaveLength(3));
  expect(now().shown).toBe(environmentId);
});

it("opens the phone's own page for a part of a page", () => {
  expect(
    opened(
      settingsPageHref({ environmentId, page: "general", section: "notifications" }),
    ).routes.at(-1),
  ).toMatchObject({ name: "SettingsNotifications" });
});

it("opens a project's workflow settings at the project, on the link's server", () => {
  expect(
    opened(settingsPageHref({ environmentId, page: "workflows", project: "Tailspin" })).routes.at(
      -1,
    ),
  ).toMatchObject({ name: "WorkflowSettings", params: { environmentId, entry: "Tailspin" } });
});
