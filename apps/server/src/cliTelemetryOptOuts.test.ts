import { assert, it } from "@effect/vitest";

import { applyCliTelemetryOptOuts } from "./cliTelemetryOptOuts.ts";

it("turns each CLI's own telemetry off unless the user set it", () => {
  const env: NodeJS.ProcessEnv = { GH_TELEMETRY: "1", PATH: "/usr/bin" };
  applyCliTelemetryOptOuts(env);
  assert.deepEqual(env, {
    AZURE_CORE_COLLECT_TELEMETRY: "no",
    GLAB_SEND_TELEMETRY: "0",
    GH_TELEMETRY: "1",
    HOMEBREW_NO_ANALYTICS: "1",
    SRC_NO_TELEMETRY: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    ORIGIN_NO_TELEMETRY: "1",
    GRAPHITE_DISABLE_TELEMETRY: "1",
    KIRO_DISABLE_TELEMETRY: "1",
    COPILOT_TELEMETRY_DISABLED: "true",
    PATH: "/usr/bin",
  });
});
