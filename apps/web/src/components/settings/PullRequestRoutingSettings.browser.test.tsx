import type { EnvironmentPresentation } from "~/state/environments";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { PullRequestRoutingSettings } from "./PullRequestRoutingSettings";

const environment = (label: string) =>
  ({
    environmentId: label,
    label,
    entry: { target: { environmentId: label }, profile: { _tag: "None" } },
  }) as unknown as EnvironmentPresentation;

describe("PullRequestRoutingSettings", () => {
  it("shows only with two environments or more", async () => {
    await using screen = await render(
      <PullRequestRoutingSettings environments={[environment("Laptop")]} />,
    );
    const section = screen.getByRole("button", { name: /^Pull request sharing/ });
    await expect.element(section).not.toBeInTheDocument();

    await screen.rerender(
      <PullRequestRoutingSettings environments={[environment("Laptop"), environment("Studio")]} />,
    );
    await expect.element(section).toBeVisible();
  });
});
