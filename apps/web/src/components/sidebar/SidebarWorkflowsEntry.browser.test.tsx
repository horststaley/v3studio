import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarWorkflowsEntry } from "./SidebarWorkflowsEntry";

const studio = EnvironmentId.make("studio");
const laptop = EnvironmentId.make("laptop");

/** An app that knows two servers, of which only "studio" has workflows on. */
function appConnectedTo(...connected: ReadonlyArray<EnvironmentId>) {
  const { connectedEnvironmentIdsAtom } = environmentSummaries;
  const { serverConfigsAtom } = environmentPresentations;
  const config = (workflowsEnabled: boolean) => ({ settings: { workflowsEnabled } });
  const configs = new Map([
    [studio, config(true)],
    [laptop, config(false)],
  ]);
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(connectedEnvironmentIdsAtom, connected),
      Atom.initialValue(serverConfigsAtom as Atom.Atom<unknown>, configs),
    ],
  });
  registry.mount(connectedEnvironmentIdsAtom);
  registry.mount(serverConfigsAtom);
  return {
    ui: (
      <RegistryContext value={registry}>
        <SidebarProvider>
          <SidebarWorkflowsEntry />
        </SidebarProvider>
      </RegistryContext>
    ),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

it("shows Workflows while a connected server has them on", async () => {
  await page.viewport(1280, 800);
  using both = appConnectedTo(studio, laptop);
  using without = appConnectedTo(laptop);
  await using screen = await render(both.ui);
  const link = screen.getByRole("link", { name: "Workflows", exact: true });
  await expect.element(link).toBeVisible();

  await screen.rerender(without.ui);
  await expect.element(link).not.toBeInTheDocument();

  await screen.rerender(both.ui);
  await expect.element(link).toBeVisible();
});

it("opens Workflows from the keyboard, and is marked there and on a run's page", async () => {
  await page.viewport(1280, 800);
  using app = appConnectedTo(studio);
  await using screen = await render(app.ui, { router: "/needs-you" });
  const router = screen.router!;
  const link = screen.getByRole("link", { name: "Workflows", exact: true });
  await expect.element(link).not.toHaveAttribute("aria-current");

  await userEvent.tab();
  await expect.element(link).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(link).toHaveAttribute("aria-current", "page");
  expect(router.state.location.pathname).toBe("/workflows");

  await act(() => router.navigate({ href: "/workflows?env=studio&run=run-1" }));
  await expect.element(link).toHaveAttribute("aria-current", "page");
  await act(() => router.navigate({ href: "/studio/thread-1" }));
  await expect.element(link).not.toHaveAttribute("aria-current");
});
