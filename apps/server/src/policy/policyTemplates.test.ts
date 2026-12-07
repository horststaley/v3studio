import { assert, it } from "@effect/vitest";
import {
  WINDOWS_POLICY_GROUPS,
  WINDOWS_POLICY_LISTS,
  WINDOWS_POLICY_VALUES,
} from "@t3tools/shared/managedPolicyFile";

import { hasCloudPublicConfig } from "../cloud/publicConfig.ts";
import { windowsAdmx } from "./policyTemplates.ts";

// The reader still accepts Telemetry so deployed policies load, but nothing reads it any more, so
// no Group Policy control offers it. Connect has no control in builds without T3 Connect.
const IGNORED_WINDOWS_VALUES = new Set(["Telemetry", ...(hasCloudPublicConfig ? [] : ["Connect"])]);

it("gives every registry value the Windows reader accepts a Group Policy control", () => {
  const admx = windowsAdmx();
  for (const name of Object.keys(WINDOWS_POLICY_VALUES)) {
    if (IGNORED_WINDOWS_VALUES.has(name)) {
      assert.notInclude(admx, `valueName="${name}"`);
      continue;
    }
    assert.include(admx, `valueName="${name}"`);
  }
  for (const key of Object.keys(WINDOWS_POLICY_LISTS)) {
    assert.include(admx, `key="SOFTWARE\\Policies\\V3Studio\\${key}"`);
  }
  for (const name of Object.keys(WINDOWS_POLICY_GROUPS)) {
    assert.include(admx, `valueName="${name}"`);
  }
});
