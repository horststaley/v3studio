import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { WorkflowAdvice } from "./WorkflowQuestionCard";

const at = "2026-12-20T09:05:00.000Z";

describe("WorkflowAdvice", () => {
  it.each(["Send it back", "Go on with an instruction"])(
    "sends the advice it shows under %s, never newer advice not yet seen",
    async (choice) => {
      const onSend = vi.fn();
      const advice = (text: string) => (
        <WorkflowAdvice advice={{ text, at }} choice={choice} disabled={false} onSend={onSend} />
      );
      await using screen = await render(advice("Say zero as “no reading”."));
      const send = screen.getByRole("button", { name: `${choice} with this advice` });
      await expect.element(send).toBeVisible();

      await screen.rerender(advice("Drop the chart."));
      await expect
        .element(screen.getByText("Say zero as “no reading”.", { exact: false }))
        .toBeVisible();
      expect(screen.getByText("Drop the chart.", { exact: false }).query()).toBeNull();
      await send.click();
      expect(onSend.mock.calls).toEqual([["Say zero as “no reading”."]]);

      await screen.getByRole("button", { name: "Show its newer advice" }).click();
      await expect.element(screen.getByText("Drop the chart.", { exact: false })).toBeVisible();
      expect(screen.getByRole("button", { name: "Show its newer advice" }).query()).toBeNull();
      await send.click();
      expect(onSend.mock.calls[1]).toEqual(["Drop the chart."]);
    },
  );

  it("offers no button under a question that takes no advice as a reason", async () => {
    await using screen = await render(
      <WorkflowAdvice
        advice={{ text: "Merge it.", at }}
        choice={null}
        disabled={false}
        onSend={() => {}}
      />,
    );
    await expect.element(screen.getByText("Merge it.", { exact: false })).toBeVisible();
    expect(screen.getByRole("button").query()).toBeNull();
  });
});
