import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowMergeChange, WorkflowQuestion } from "@t3tools/contracts/workflow";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { WorkflowQuestionCard } from "./WorkflowQuestionCard";

const head = "0123456789abcdef0123456789abcdef01234567";
const card = (change: WorkflowMergeChange) => {
  const question: WorkflowQuestion = {
    runId: "run-1",
    name: `merge/${head}`,
    asking: "asking-1",
    kind: "merge",
    request: {
      title: "Merge DEMO-12, Show the week's rain?",
      choices: ["Merge", "Hold"],
      data: { head, body: `Merge demo/garden#12 into main at ${head}`, change },
    },
    askedAt: "2027-01-01T10:00:00.000Z",
    thread: null,
  };
  return (
    <WorkflowQuestionCard
      environmentId={EnvironmentId.make("garden")}
      question={question}
      stepTitle={null}
      pictured={null}
      onOpenThread={() => {}}
    />
  );
};

it("shows what changes as plain text, whatever it holds, and the reviewers' points once unfolded", async () => {
  const changes = "**Rain** shows. See [the page](https://example.com) <b>now</b>.";
  await using screen = await render(
    card({
      summary: { changes, unsure: "Heavy rain is untried." },
      points: ["Reviewer 1: the total could say more", "Reviewer 2: names nearly touch"],
    }),
  );
  await expect.element(screen.getByText(changes, { exact: true })).toBeVisible();
  expect(screen.getByRole("link").query()).toBeNull();
  await expect.element(screen.getByText("Heavy rain is untried.")).toBeVisible();
  await expect
    .element(screen.getByText("Written by the builder, checked by the reviewers"))
    .toBeVisible();
  await expect
    .element(screen.getByText("Merge demo/garden#12 into main at 0123456", { exact: true }))
    .toBeVisible();

  expect(screen.getByText("Reviewer 2: names nearly touch").query()).toBeNull();
  await screen.getByRole("button", { name: "2 small points from the reviewers" }).click();
  await expect.element(screen.getByText("Reviewer 2: names nearly touch")).toBeVisible();
});

it("says that there is no summary, and still takes an answer", async () => {
  await using screen = await render(card({ summary: null, points: [] }));
  await expect
    .element(screen.getByText("has no summary that can be shown here", { exact: false }))
    .toBeVisible();
  expect(screen.getByText("Written by the builder", { exact: false }).query()).toBeNull();
  await expect.element(screen.getByRole("button", { name: "Merge", exact: true })).toBeVisible();
});
