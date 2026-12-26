import { assert, it } from "@effect/vitest";

import { hasOwnProviderSession } from "./WorkflowAgents.ts";

const step = { workflowRun: { runId: "run-7", workflow: "fix", step: "write" } };

it("a Codex workflow step gets an app-server of its own, and an ordinary Codex thread shares one", () => {
  assert.isTrue(hasOwnProviderSession({ driver: "codex", sharesSessions: true, thread: step }));
  assert.isFalse(hasOwnProviderSession({ driver: "codex", sharesSessions: true, thread: {} }));
  // Other providers that share a process keep sharing it; one process per thread stays so.
  assert.isFalse(hasOwnProviderSession({ driver: "opencode", sharesSessions: true, thread: step }));
  assert.isTrue(
    hasOwnProviderSession({ driver: "claudeAgent", sharesSessions: false, thread: {} }),
  );
});
