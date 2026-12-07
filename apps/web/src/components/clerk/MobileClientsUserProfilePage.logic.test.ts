import type { RelayClientDeviceRecord } from "@t3tools/contracts/relay";
import { rebrandText } from "@t3tools/shared/brand";
import { describe, expect, it } from "vite-plus/test";

import { mobileClientPlatformLabel } from "./MobileClientsUserProfilePage.logic";

describe("mobileClientPlatformLabel", () => {
  it("keeps T3 Code's name for its phone app through the build's rename", () => {
    const device = {
      platform: "ios",
      iosMajorVersion: 18,
      appVersion: "1.4.2",
    } as RelayClientDeviceRecord;
    expect(rebrandText(mobileClientPlatformLabel(device))).toBe("iOS 18 · T3 Code 1.4.2");
  });
});
