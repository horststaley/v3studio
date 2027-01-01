import type { StudioChange } from "@t3tools/contracts/studio";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: {
    label: string;
    disabled?: boolean;
    loading?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={props.disabled || props.loading} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../state/query", () => ({}));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({}));

import { StudioChangeRow } from "./StudioChangeRow";

const change: StudioChange = {
  id: "change-1",
  title: "Daily digest times",
  project: "Tailspin",
  before: "08:00",
  after: "07:30",
  page: "workflows",
  changedAt: "2026-12-30T10:00:00.000Z",
  undone: null,
};
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));
const draw = (shown: StudioChange, onUndo: () => Promise<string | null>, canUndo = true) =>
  act(() => root.render(<StudioChangeRow change={shown} canUndo={canUndo} onUndo={onUndo} />));
const undo = () => container.querySelector("button");

it("shows the setting, before and after, and says why an undo changed nothing", async () => {
  const onUndo = vi.fn(() => Promise.resolve("It was changed again since."));
  draw(change, onUndo);
  expect(container.textContent).toContain("Daily digest times · Tailspin");
  expect(container.textContent).toContain("08:00 → 07:30");
  await act(async () => undo()?.click());
  expect(onUndo).toHaveBeenCalledOnce();
  expect(container.textContent).toContain("It was changed again since.");
  expect(undo()?.disabled).toBe(false);
  // Undone elsewhere since: the row says where, and has nothing left to undo.
  draw({ ...change, undone: { at: change.changedAt, by: "Ada's Mac" } }, onUndo);
  expect(container.textContent).toContain("Undone from Ada's Mac");
  expect(container.textContent).not.toContain("It was changed again since.");
  expect(undo()).toBeNull();
});

it("offers no undo to a device that may not change settings", () => {
  draw(change, () => Promise.resolve(null), false);
  expect(undo()?.disabled).toBe(true);
});
