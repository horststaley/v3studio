import type { ModelCapabilities } from "@t3tools/contracts/model";
import { describe, expect, it } from "vite-plus/test";

import { changedProviderOptions, resolveProviderOptionDescriptors } from "./providerOptions";

const capabilities: ModelCapabilities = {
  optionDescriptors: [
    { id: "fastMode", label: "Fast Mode", type: "boolean" },
    { id: "ultracode", label: "Ultracode", type: "boolean" },
    {
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        { id: "default", label: "Standard", isDefault: true },
        { id: "priority", label: "Priority" },
      ],
    },
  ],
};
const changed = (selections: ReadonlyArray<{ id: string; value: string | boolean }>) =>
  changedProviderOptions(
    resolveProviderOptionDescriptors({ capabilities, selections }),
    capabilities,
  ).map(({ id }) => id);

describe("changedProviderOptions", () => {
  it("leaves out options at their standard value, chosen or not", () => {
    expect(changed([])).toEqual([]);
    expect(
      changed([
        { id: "fastMode", value: false },
        { id: "ultracode", value: false },
        { id: "serviceTier", value: "default" },
      ]),
    ).toEqual([]);
  });
  it("keeps the ones the owner changed", () => {
    expect(
      changed([
        { id: "ultracode", value: true },
        { id: "serviceTier", value: "priority" },
      ]),
    ).toEqual(["ultracode", "serviceTier"]);
  });
});
