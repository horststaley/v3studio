import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ProviderModelPicker } from "./ProviderModelPicker";

const first = ProviderInstanceId.make("codex");
const second = ProviderInstanceId.make("codex_second");
const entries = deriveProviderInstanceEntries(
  [first, second].map((instanceId) => ({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName: instanceId === first ? "First account" : "Second account",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  })),
);
const models = [{ slug: "original", name: "Original model" }];

function Picker({ model, label }: { readonly model: string; readonly label?: string }) {
  return (
    <SharedTooltipProvider>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={first}
        model={model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={
          new Map([
            [first, models],
            [second, models],
          ])
        }
        isComposerOwned={false}
        namesInstances
        {...(label === undefined ? {} : { triggerLabel: label })}
        onInstanceModelChange={() => undefined}
      />
    </SharedTooltipProvider>
  );
}

it("names the account of a model that is set", async () => {
  await using screen = await render(<Picker model="original" />);
  await screen.getByText("Original model").hover();
  await expect.element(page.getByText("Original model · First account")).toBeVisible();
});

it("names no account while no model is set, since the picker only opens on that one", async () => {
  await using screen = await render(<Picker model="" label="Server's default" />);
  await screen.getByText("Server's default").hover();
  await expect.element(page.getByText("Server's default").nth(1)).toBeVisible();
  expect(page.getByText("First account").query()).toBeNull();
});
