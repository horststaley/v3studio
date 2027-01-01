import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { StudioPage } from "@t3tools/contracts/studio";
import { parseSettingsPageHref, settingsPageHref } from "@t3tools/shared/settingsPageLinks";
import { expect, it } from "vite-plus/test";

import type { RootStackNavigation } from "../../lib/root-stack-reset";
import { openSettingsPageLink } from "./settingsPageLink";

const environmentId = EnvironmentId.make("env-1");

/** The routes a link in a message leaves open. */
function opened(href: string) {
  const link = parseSettingsPageHref(href);
  if (link === null) throw new Error(`Not a settings page: ${href}`);
  let routes: ReadonlyArray<unknown> = [];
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
  );
  return routes;
}

it("opens every page the Studio chat links to, over the Settings list", () => {
  for (const page of StudioPage.literals) {
    const routes = opened(settingsPageHref({ environmentId, page }));
    expect(routes.slice(0, 2)).toMatchObject([{ name: "Home" }, { name: "Settings" }]);
    expect(routes, page).toHaveLength(3);
  }
});

it("opens a project's workflow settings at the project, on the link's server", () => {
  expect(
    opened(settingsPageHref({ environmentId, page: "workflows", project: "Tailspin" })).at(-1),
  ).toMatchObject({ name: "WorkflowSettings", params: { environmentId, entry: "Tailspin" } });
});
