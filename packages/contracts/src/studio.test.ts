import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { LinkedWorkflowOrigin } from "./orchestrationV2.ts";

it("lets no linked machine's run name the Studio chat's role", () => {
  const isLinked = Schema.is(LinkedWorkflowOrigin);
  const origin = { environmentId: "other", runId: "run", workflow: "loop-studio", step: "chat" };
  expect(isLinked({ ...origin, role: "builder" })).toBe(true);
  expect(isLinked({ ...origin, role: "studio" })).toBe(false);
});
