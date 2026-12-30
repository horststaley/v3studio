import { expect } from "vite-plus/test";
import { page, type Locator } from "vite-plus/test/browser";

/**
 * Opens a collapsed panel and waits until all of it shows. Playwright scrolls a half-open panel to
 * reach what it clicks inside, which then slides away under the pointer as the panel grows.
 */
export async function openPanel(trigger: Locator): Promise<void> {
  await trigger.click();
  await expect.element(trigger).toHaveAttribute("aria-controls");
  const panel = document.getElementById(trigger.element().getAttribute("aria-controls")!)!;
  await expect
    .element(page.elementLocator(panel))
    .toSatisfy((element: Element) => element.clientHeight === element.scrollHeight);
}
