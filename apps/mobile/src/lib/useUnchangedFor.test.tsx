import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { useUnchangedFor } from "./useUnchangedFor";

function Page(props: { readonly size: string }) {
  return useUnchangedFor(props.size, 1000) ? "settled" : "changing";
}

it("waits out every change of a fold, and starts again with the next one", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const page = document.createElement("div");
  const root = createRoot(page);
  onTestFinished(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });
  const show = (size: string) => act(() => root.render(<Page size={size} />));
  const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

  show("open");
  expect(page.textContent).toBe("settled");
  show("closing");
  expect(page.textContent).toBe("changing");
  wait(999);
  show("closed");
  wait(999);
  expect(page.textContent).toBe("changing");
  wait(1);
  expect(page.textContent).toBe("settled");
  show("open");
  expect(page.textContent).toBe("changing");
});
