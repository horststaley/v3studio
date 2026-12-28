import type { WorkflowStep } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { WorkflowWakeLog } from "./WorkflowWakeLog";

const wake = (name: string, minute: number, fields: Partial<WorkflowStep>): WorkflowStep => ({
  name,
  kind: "agent",
  status: "completed",
  attempts: 1,
  detail: null,
  threadId: "chat",
  environmentId: null,
  result: null,
  said: null,
  startedAt: new Date(Date.UTC(2026, 10, 1, 12, minute)).toISOString(),
  endedAt: new Date(Date.UTC(2026, 10, 1, 12, minute + 1)).toISOString(),
  ...fields,
});

describe("WorkflowWakeLog", () => {
  it("lists the times a dispatcher was woken, newest first, each with how it answered", async () => {
    await using screen = await render(
      <WorkflowWakeLog
        steps={[
          wake("thread", 0, { title: "Started", outcome: "Two beds are dug." }),
          wake("events/0", 1, { kind: "wait", title: "Waiting for news", bookkeeping: true }),
          wake("wake/0/0", 3, { title: "The beans merged" }),
          wake("wake/1/0", 5, { title: "You answered: Yes", status: "running", endedAt: null }),
        ]}
      />,
    );
    expect(screen.container.querySelectorAll("h3")).toHaveLength(1);
    expect([...screen.container.querySelectorAll("li")].map((line) => line.textContent)).toEqual([
      expect.stringMatching(/You answered: Yes.*Working on it/),
      expect.stringMatching(/The beans merged.*It wrote nothing\./),
      expect.stringMatching(/Started.*Two beds are dug\./),
    ]);
    await screen.rerender(<WorkflowWakeLog steps={[]} />);
    await expect.element(screen.getByText("Nothing has woken it yet.")).toBeVisible();
  });
});
