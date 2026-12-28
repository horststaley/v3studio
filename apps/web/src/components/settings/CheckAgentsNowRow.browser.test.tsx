import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import "~/index.css";

import { render } from "../../../test/render";

const commands = vi.hoisted(() => ({ refreshProviders: vi.fn() }));
const grants = vi.hoisted(() => ({ scopes: new Set<string>() }));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((_id: unknown, scope: string) => grants.scopes.has(scope)) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await original()),
    useAtomCommand: ((atom: unknown) =>
      atom === serverEnvironment.refreshProviders ? commands.refreshProviders : vi.fn()) as never,
  };
});

import { CheckAgentsNowRow } from "./CheckAgentsNowRow";

const environmentId = EnvironmentId.make("check-agents-test");
const button = (screen: Awaited<ReturnType<typeof render>>) =>
  screen.getByRole("button", { name: "Check agents now" });

describe("CheckAgentsNowRow", () => {
  it("says what it contacts, asks nothing until pressed, then asks the server once", async () => {
    grants.scopes = new Set([AuthProvidersManageScope]);
    commands.refreshProviders.mockReset();
    commands.refreshProviders.mockResolvedValue({ _tag: "Success", value: { providers: [] } });
    await using screen = await render(<CheckAgentsNowRow environmentId={environmentId} />);

    await expect
      .element(
        screen.getByText(
          /once, on npm, their vendors' sites or the package manager that installed them/,
        ),
      )
      .toBeVisible();
    expect(commands.refreshProviders).not.toHaveBeenCalled();

    await button(screen).click();
    expect(commands.refreshProviders).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { checkForUpdates: true },
    });
    await expect.element(button(screen)).toBeEnabled();
  });

  it("can't be pressed by a session that may not manage providers", async () => {
    grants.scopes = new Set();
    commands.refreshProviders.mockReset();
    await using screen = await render(<CheckAgentsNowRow environmentId={environmentId} />);

    await expect.element(button(screen)).toBeDisabled();
    expect(commands.refreshProviders).not.toHaveBeenCalled();
  });
});
