import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { WorkflowQuestionCard } from "./WorkflowQuestionCard";

const question: WorkflowQuestion = {
  runId: "run-1",
  name: "root",
  asking: "asking-1",
  request: { title: "Run this as root on garden-server?", choices: ["Run it", "No"] },
  askedAt: "2026-12-29T10:00:00.000Z",
  thread: null,
};
const card = (asked: WorkflowQuestion) => (
  <WorkflowQuestionCard
    environmentId={EnvironmentId.make("garden")}
    question={asked}
    stepTitle={null}
    pictured={null}
    onOpenThread={() => {}}
  />
);

it("sends the owner to their phone for a Yes that has to be signed, and still takes a No", async () => {
  await using screen = await render(card({ ...question, signed: { server: "garden-server" } }));
  await expect.element(screen.getByText("Answer this on your phone")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "No", exact: true })).toBeVisible();
  expect(screen.getByRole("button", { name: "Run it" }).query()).toBeNull();

  await screen.rerender(card(question));
  await expect.element(screen.getByRole("button", { name: "Run it" })).toBeVisible();
  expect(screen.getByText("Answer this on your phone").query()).toBeNull();
});
