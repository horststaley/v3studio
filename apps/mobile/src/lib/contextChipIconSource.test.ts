import { describe, expect, it, vi } from "vite-plus/test";

import { modelChipIcon } from "./contextChipIconSource";

vi.mock("./contextChipIcons.generated", () => ({
  CONTEXT_CHIP_ICON_SOURCES: { bot: "bot.png" },
  PROVIDER_CHIP_ICONS: { codex: { source: "codex.png", tintsIcon: true } },
}));
vi.mock("./markdownFileIcons", () => ({
  markdownFileIconSource: vi.fn(),
  markdownIconAssetUri: vi.fn(),
}));

describe("modelChipIcon", () => {
  it("shows the bundled logo while the provider's image is held back", () => {
    expect(
      modelChipIcon({ driver: "codex", iconUrl: "https://x.test/icon.png" }, () => false),
    ).toEqual({ source: "codex.png", tintsIcon: true });
    expect(
      modelChipIcon({ driver: "codex", iconUrl: "https://x.test/icon.png" }, () => true),
    ).toEqual({ source: { uri: "https://x.test/icon.png" }, tintsIcon: false });
  });
});
