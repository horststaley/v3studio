import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { CloudAuthProvider } from "./CloudAuthProvider";
import { startT3Connect } from "./connectStart";

const navigate = vi.hoisted(() => vi.fn());
const attach = vi.hoisted(() => vi.fn());

vi.mock("expo-secure-store", () => ({ getItem: () => null, setItem: () => {} }));
vi.mock("@clerk/expo", () => ({
  ClerkProvider: ({ children }: { children?: ReactNode }) => <div data-clerk="">{children}</div>,
  getClerkInstance: () => ({}),
}));
vi.mock("@clerk/expo/token-cache", () => ({ tokenCache: {} }));
vi.mock("@clerk/expo/resource-cache", () => ({ resourceCache: {} }));
vi.mock("../../lib/rootNavigation", () => ({
  rootNavigationRef: { navigate },
  whenRootNavigationReady: (run: () => void) => run(),
}));
vi.mock("./cloudAccountService", () => ({
  cloudAccountService: { attach },
  deactivateCloudRelayAccount: vi.fn(),
}));
vi.mock("./publicConfig", () => ({
  hasCloudBuildConfig: () => true,
  resolveCloudPublicConfig: () => ({
    clerk: { publishableKey: "pk_test_example" },
    relay: { url: "https://relay.example.test" },
  }),
}));

it("mounts Clerk and opens its sign-in only once the user starts T3 Connect", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <CloudAuthProvider>
        <span>app</span>
      </CloudAuthProvider>,
    ),
  );
  expect(container.querySelector("[data-clerk]")).toBeNull();
  expect(container.textContent).toBe("app");
  expect(attach).not.toHaveBeenCalled();

  act(() => startT3Connect());
  expect(container.querySelector("[data-clerk]")?.textContent).toBe("app");
  expect(attach).toHaveBeenCalledOnce();
  expect(navigate).toHaveBeenCalledExactlyOnceWith("SettingsAuth");
  act(() => root.unmount());
});
