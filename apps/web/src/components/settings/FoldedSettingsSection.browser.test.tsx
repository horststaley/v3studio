import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  type SourceControlProviderDiscoveryItem,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import * as Option from "effect/Option";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { openPanel } from "../../../test/openPanel";
import { act, render } from "../../../test/render";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SourceControlHosts } from "./SourceControlSettings";

const state = vi.hoisted(() => ({
  searchTargetId: null as string | null,
  listeners: new Set<() => void>(),
}));

vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.searchTargetId,
    ),
}));

function setSearchTarget(id: string | null) {
  state.searchTargetId = id;
  for (const listener of state.listeners) listener();
}

describe("FoldedSettingsSection", () => {
  it("reopens on a repeat jump after the user folded it", async () => {
    setSearchTarget(null);
    await using screen = await render(
      <FoldedSettingsSection id="advanced" title="Advanced">
        <div>Folded body</div>
      </FoldedSettingsSection>,
    );
    const trigger = screen.getByRole("button", { name: "Advanced" });
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");

    await act(() => setSearchTarget("advanced"));
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    await act(() => setSearchTarget(null));

    await trigger.click();
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");

    await act(() => setSearchTarget("advanced"));
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
  });

  it("opens for a search result it holds, and stays closed for any other", async () => {
    setSearchTarget(null);
    await using screen = await render(
      <FoldedSettingsSection id="more" title="More" opensFor={["gitlab"]}>
        <div>Folded body</div>
      </FoldedSettingsSection>,
    );
    const trigger = screen.getByRole("button", { name: "More" });
    await act(() => setSearchTarget("github"));
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    await act(() => setSearchTarget("gitlab"));
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
  });
});

describe("SourceControlHosts", () => {
  const host = (
    kind: string,
    label: string,
    fields: Partial<SourceControlProviderDiscoveryItem> = {},
  ): SourceControlProviderDiscoveryItem => ({
    kind: SourceControlProviderKind.make(kind),
    label,
    status: "missing",
    version: Option.none(),
    installHint: `Install the ${label} command with \`brew install ${kind}\`.`,
    detail: Option.none(),
    auth: {
      status: "unknown",
      account: Option.none(),
      host: Option.none(),
      detail: Option.none(),
    },
    ...fields,
  });

  const signedInGitHub = host("github", "GitHub", {
    status: "available",
    auth: {
      status: "authenticated",
      account: Option.some("sam"),
      host: Option.some("github.com"),
      detail: Option.none(),
    },
  });
  const hosts = (
    items: ReadonlyArray<SourceControlProviderDiscoveryItem>,
    settings = DEFAULT_SERVER_SETTINGS,
  ) => (
    <SourceControlHosts
      title="Hosts"
      hosts={items}
      settings={settings}
      projectHosts={new Set()}
      panel={() => undefined}
      onOffer={undefined}
    />
  );
  const both = [signedInGitHub, host("gitlab", "GitLab")];

  it("keeps a host nobody set up behind More, and its install command until it is opened", async () => {
    setSearchTarget(null);
    await using screen = await render(hosts(both));
    const more = screen.getByRole("button", { name: /^More code hosts/ });
    const gitlab = screen.getByRole("button", { name: "Toggle GitLab details" });
    await expect.element(screen.getByText("GitHub", { exact: true })).toBeVisible();
    await expect.element(more).toHaveAttribute("aria-expanded", "false");
    await expect.element(gitlab).not.toBeInTheDocument();

    await openPanel(more);
    await expect.element(gitlab).toBeVisible();
    await expect.element(screen.getByText(/brew install gitlab/)).not.toBeInTheDocument();
    await userEvent.click(gitlab);
    await expect
      .element(screen.getByText("Install the GitLab command with brew install gitlab."))
      .toBeVisible();
  });

  it("opens More and the host a search leads to", async () => {
    setSearchTarget("source-control-host-gitlab");
    await using screen = await render(hosts(both));
    await expect.element(screen.getByText(/brew install gitlab/)).toBeVisible();
  });

  it("keeps a host open where it is while someone turns it on", async () => {
    setSearchTarget(null);
    await using screen = await render(hosts(both));
    await openPanel(screen.getByRole("button", { name: /^More code hosts/ }));
    await userEvent.click(screen.getByRole("button", { name: "Toggle GitLab details" }));
    await screen.rerender(
      hosts(both, {
        ...DEFAULT_SERVER_SETTINGS,
        offeredSourceControlProviders: { [SourceControlProviderKind.make("gitlab")]: true },
      }),
    );
    await expect.element(screen.getByText(/brew install gitlab/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /^More code hosts/ })).toBeVisible();
  });

  it("keeps it there too when no other host is in use any more", async () => {
    setSearchTarget(null);
    await using screen = await render(hosts(both));
    await openPanel(screen.getByRole("button", { name: /^More code hosts/ }));
    await userEvent.click(screen.getByRole("button", { name: "Toggle GitLab details" }));
    await screen.rerender(
      hosts([host("github", "GitHub"), host("gitlab", "GitLab")], {
        ...DEFAULT_SERVER_SETTINGS,
        offeredSourceControlProviders: {
          [SourceControlProviderKind.make("github")]: false,
          [SourceControlProviderKind.make("gitlab")]: true,
        },
      }),
    );
    await expect.element(screen.getByText(/brew install gitlab/)).toBeVisible();
    await expect.element(screen.getByText("GitHub", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /^More code hosts/ })).toBeVisible();
  });

  it("lists every host again once someone turns the last one off", async () => {
    setSearchTarget(null);
    const github = SourceControlProviderKind.make("github");
    const items = [host("github", "GitHub"), host("gitlab", "GitLab")];
    const offering = (offered: boolean) =>
      hosts(items, {
        ...DEFAULT_SERVER_SETTINGS,
        offeredSourceControlProviders: { [github]: offered },
      });
    await using screen = await render(offering(true));
    await userEvent.click(screen.getByRole("button", { name: "Toggle GitHub details" }));
    await expect.element(screen.getByRole("button", { name: /^More code hosts/ })).toBeVisible();
    await screen.rerender(offering(false));
    await expect.element(screen.getByText("GitLab", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /^More code hosts/ }))
      .not.toBeInTheDocument();
  });

  it("lists every host when none is in use, also while someone opens one", async () => {
    setSearchTarget(null);
    await using screen = await render(
      hosts([host("gitlab", "GitLab"), host("bitbucket", "Bitbucket")]),
    );
    await userEvent.click(screen.getByRole("button", { name: "Toggle GitLab details" }));
    await expect.element(screen.getByText(/brew install gitlab/)).toBeVisible();
    await expect.element(screen.getByText("GitLab", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Bitbucket", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /^More code hosts/ }))
      .not.toBeInTheDocument();
  });
});
