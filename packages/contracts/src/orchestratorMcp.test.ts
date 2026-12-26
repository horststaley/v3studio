import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import { OrchestratorMcpThreadSendInput } from "./orchestratorMcp.ts";

const decodeSend = Schema.decodeUnknownSync(OrchestratorMcpThreadSendInput);
const encodeSend = Schema.encodeSync(OrchestratorMcpThreadSendInput);
const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const encodeDescriptor = Schema.encodeSync(ExecutionEnvironmentDescriptor);

describe("a linked workflow run's step", () => {
  it("round-trips on a send, and an older send still decodes without one", () => {
    const older = { threadId: "thread-1", message: "Check it.", mode: "queue" };
    const send = {
      ...older,
      clientRequestId: "workflow:c",
      workflowRun: {
        environmentId: "env-a",
        runId: "run-1",
        workflow: "fix",
        step: "check",
        role: "reviewer",
      },
    };
    expect(encodeSend(decodeSend(send))).toEqual(send);
    expect(decodeSend(older).workflowRun).toBeUndefined();
    expect(() =>
      decodeSend({ ...send, workflowRun: { ...send.workflowRun, step: " " } }),
    ).toThrow();
    expect(() =>
      decodeSend({ ...send, workflowRun: { ...send.workflowRun, role: "owner" } }),
    ).toThrow();
  });

  it("is a capability an environment advertises, absent on older ones", () => {
    const descriptor = {
      environmentId: "environment-1",
      label: "Laptop",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.1.16",
      capabilities: { repositoryIdentity: true, workflowRoles: true },
    } as const;
    expect(decodeDescriptor(descriptor).capabilities.workflowStepContinue).toBeUndefined();
    const current = {
      ...descriptor,
      capabilities: { ...descriptor.capabilities, workflowStepContinue: true },
    };
    expect(encodeDescriptor(decodeDescriptor(current))).toEqual(current);
  });
});
