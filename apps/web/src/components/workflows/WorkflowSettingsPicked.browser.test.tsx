import type { WorkflowSettingsJson as Json } from "@t3tools/client-runtime/workflow-settings";
import { timeText } from "@t3tools/client-runtime/workflow-settings-picks";
import type { WorkflowSettingsField } from "@t3tools/contracts/workflowSettings";
import { type ComponentType, useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { type FrameEntry, WorkflowSettingsFrame } from "./WorkflowSettingsFrame";
import { PickedNumber, PickedSites, PickedTimes, PickedZone } from "./WorkflowSettingsPicked";

interface ControlProps {
  readonly field: WorkflowSettingsField;
  readonly value: Json | undefined;
  readonly disabled: boolean;
  readonly onChange: (value: Json | undefined) => void;
}

/** A control of `field` that starts at `first`, and every value it gave. */
function setup(
  Shown: ComponentType<ControlProps>,
  more: Partial<WorkflowSettingsField>,
  first: Json,
) {
  const saved: Array<Json | undefined> = [];
  const field = {
    key: "a",
    kind: "text",
    title: "Digest time",
    optional: true,
    confirm: false,
    ...more,
  } as const;
  function Control() {
    const [value, setValue] = useState<Json | undefined>(first);
    return (
      <Shown
        field={field}
        value={value}
        disabled={false}
        onChange={(next) => {
          saved.push(next);
          setValue(next);
        }}
      />
    );
  }
  return { saved, Control };
}

const Times = (props: ControlProps) => <PickedTimes {...props} several />;
const Looks = (props: ControlProps) => <PickedNumber {...props} takes="2 minutes" />;

describe("the picked settings", () => {
  it("changes, adds and removes a time, and takes none twice", async () => {
    const { saved, Control } = setup(Times, { optional: false }, "8:30 18:00");
    await using screen = await render(<Control />);
    const first = screen.getByLabelText(`Digest time, ${timeText("08:30")}`);
    await expect.element(first).toHaveValue("08:30");
    // Opening the page changes nothing, however a time is written.
    expect(saved).toEqual([]);

    await userEvent.fill(first, "18:00");
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(`${timeText("18:00")} is on the list already.`);
    expect(saved).toEqual([]);
    // Left like that, the row is back at its own time and has nothing to say. A Tab alone goes from
    // the hour to the minute, still in the field.
    screen.getByRole("button", { name: "Add a time" }).element().focus();
    await expect.element(first).toHaveValue("08:30");
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    await userEvent.fill(first, "07:15");
    expect(saved).toEqual(["07:15 18:00"]);

    await userEvent.click(screen.getByRole("button", { name: "Add a time" }));
    expect(saved.at(-1)).toBe("07:15 18:00 12:00");
    for (const time of ["07:15", "18:00"]) {
      await userEvent.click(screen.getByRole("button", { name: `Remove ${timeText(time)}` }));
    }
    expect(saved.slice(2)).toEqual(["18:00 12:00", "12:00"]);
    // A digest needs a time, so the last one stays.
    await expect.element(screen.getByRole("button", { name: /^Remove/ })).not.toBeInTheDocument();
  });

  it("adds a site, and refuses a wrong one at once with why", async () => {
    const { saved, Control } = setup(
      PickedSites,
      { title: "Sites it may open", pattern: "^(?:\\*\\.)?(?:[a-z0-9-]+\\.)+[a-z]+$" },
      "docs.example.com",
    );
    await using screen = await render(<Control />);
    const name = screen.getByRole("textbox", { name: "Add to Sites it may open" });
    const add = screen.getByRole("button", { name: "Add a site" });
    await userEvent.fill(name, "https://api.example.com/v1");
    await userEvent.click(add);
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Write the site's name alone, such as docs.example.com or *.example.com, without https:// and without a page.",
      );
    await userEvent.fill(name, "docs.example.com");
    await userEvent.click(add);
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("docs.example.com is on the list already.");
    expect(saved).toEqual([]);
    // Once the other one is gone, it can be added.
    await userEvent.click(screen.getByRole("button", { name: "Remove docs.example.com" }));
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    await userEvent.click(add);
    expect(saved).toEqual([undefined, "docs.example.com"]);

    await userEvent.fill(name, "*.example.org");
    await userEvent.click(add);
    expect(saved.at(-1)).toBe("docs.example.com *.example.org");
    await userEvent.click(screen.getByRole("button", { name: "Remove docs.example.com" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove *.example.org" }));
    expect(saved.slice(3)).toEqual(["*.example.org", undefined]);
  });

  it("picks a number, and types one that isn't among the common ones", async () => {
    const { saved, Control } = setup(
      Looks,
      { kind: "number", title: "Looks", optional: false, picks: [15, 60], min: 1, max: 1000 },
      45,
    );
    await using screen = await render(<Control />);
    const trigger = screen.getByRole("combobox", { name: /^Looks/ });
    await expect.element(trigger).toHaveTextContent("45, about 90 minutes");
    await expect.element(trigger).toHaveAccessibleName("Looks, 45, about 90 minutes");
    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("option", { name: "60, about 2 hours" }));
    expect(saved).toEqual([60]);
    await expect.element(trigger).toHaveAccessibleName("Looks, 60, about 2 hours");

    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("option", { name: "Custom…" }));
    await userEvent.fill(screen.getByRole("textbox", { name: "Custom number" }), "90");
    await userEvent.tab();
    expect(saved.at(-1)).toBe(90);
    await expect.element(trigger).toHaveAccessibleName("Looks, 90, about 3 hours");
  });

  it("finds a time zone by its name, and shows one that the list doesn't have", async () => {
    const { saved, Control } = setup(
      PickedZone,
      {
        title: "Time zone",
        optional: false,
        zones: [...new Set([...Intl.supportedValuesOf("timeZone"), "Asia/Kolkata"])],
        default: "UTC",
      },
      "US/Pacific",
    );
    await using screen = await render(<Control />);
    await userEvent.click(screen.getByRole("combobox", { name: "Time zone, US/Pacific" }));
    await expect
      .element(page.getByRole("option", { name: /^US\/Pacific.*In use now/ }))
      .toBeVisible();
    await expect.element(page.getByRole("option", { name: /^UTC.*The server/ })).toBeVisible();
    // Of some four hundred, only those near the ones on the screen are drawn.
    expect(page.getByRole("option").elements().length).toBeLessThan(60);
    await userEvent.fill(page.getByPlaceholder("Search"), "kolk");
    await expect
      .element(page.getByRole("option", { name: /^US\/Pacific/ }))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole("option", { name: /^Asia\/Kolkata/ }));
    expect(saved).toEqual(["Asia/Kolkata"]);
  });
});

const ENTRIES: ReadonlyArray<FrameEntry> = [
  { name: "garden", title: "Garden", state: null },
  { name: "kitchen", title: "Kitchen", state: "off" },
  { name: "workshop", title: "Workshop", state: "waiting" },
];

/** The page in a window of `width`, as tall as one that has to scroll. */
async function frameAt(width: number) {
  const before = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, 600);
  const asked: string[] = [];
  function Page() {
    const [picked, setPicked] = useState("garden");
    return (
      <div data-testid="scroller" style={{ height: 600, overflowY: "auto" }}>
        <WorkflowSettingsFrame
          title="Loop"
          description={undefined}
          entries={ENTRIES}
          picked={picked}
          noun="project"
          setsUp
          canAdd
          onPick={setPicked}
          onAdd={() => asked.push("set up")}
        >
          {/* On a layer of its own, as the badge of a provider's icon is. */}
          <div style={{ height: 3000, position: "relative", zIndex: 10 }}>Every setting</div>
        </WorkflowSettingsFrame>
      </div>
    );
  }
  const screen = await render(<Page />);
  return {
    screen,
    asked,
    scroll: () => screen.getByTestId("scroller").element().scrollTo(0, 1500),
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      await page.viewport(before.width, before.height);
    },
  };
}

describe("the project of the settings", () => {
  it("is picked at the top of a narrow window, also once it has scrolled", async () => {
    await using shown = await frameAt(420);
    const { screen, asked, scroll } = shown;
    const picker = screen.getByRole("combobox", { name: "Settings for Garden" });
    const top = () => picker.element().getBoundingClientRect().top;
    expect(top()).toBeLessThan(
      screen.getByRole("heading", { name: "Loop" }).element().getBoundingClientRect().top,
    );
    await expect.element(screen.getByRole("navigation")).not.toBeInTheDocument();

    scroll();
    await expect.element(picker).toBeInViewport();
    expect(top()).toBeGreaterThanOrEqual(0);
    const at = picker.element().getBoundingClientRect();
    const seen = document.elementFromPoint(at.left + at.width / 2, at.bottom - 2);
    expect(picker.element().contains(seen)).toBe(true);

    await userEvent.click(picker);
    const offered = page.getByRole("option");
    await expect.element(offered.nth(3)).toBeVisible();
    // Inside the window, as wide as the picker it opened from.
    const list = () =>
      document.querySelector('[data-slot="select-popup"]')?.getBoundingClientRect();
    await expect.poll(() => list()?.left).toBeCloseTo(at.left, 0);
    await expect.poll(() => list()?.right).toBeCloseTo(at.right, 0);
    expect(offered.elements().map((option) => option.textContent)).toEqual([
      "Garden",
      "Kitchen (off)",
      "Workshop (waiting)",
      "Set up a project",
    ]);
    await userEvent.click(offered.nth(2));
    const waiting = screen.getByRole("combobox", { name: "Settings for Workshop (waiting)" });
    await expect.element(waiting).toBeVisible();

    await userEvent.click(waiting);
    await userEvent.click(page.getByRole("option", { name: "Set up a project" }));
    expect(asked).toEqual(["set up"]);
    // The project stays the one it was.
    await expect.element(waiting).toBeVisible();
  });

  it("is picked beside the settings in a wide window", async () => {
    await using shown = await frameAt(1280);
    const { screen, asked, scroll } = shown;
    await expect.element(screen.getByRole("combobox")).not.toBeInTheDocument();
    const list = screen.getByRole("navigation", { name: "Settings to show" });
    scroll();
    await expect.element(list).toBeInViewport();
    await userEvent.click(list.getByRole("button", { name: "Kitchen Off" }));
    await expect
      .element(list.getByRole("button", { name: "Kitchen Off" }))
      .toHaveAttribute("aria-current", "page");
    await userEvent.click(list.getByRole("button", { name: "Set up a project" }));
    expect(asked).toEqual(["set up"]);
  });
});
