import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { AssetResource } from "@t3tools/contracts/assets";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import type { AssetUrlState } from "~/assets/assetUrls";
import { getClientSettings, updateClientSettings } from "~/hooks/useSettings";

import { render } from "../../../test/render";
import { PullRequestMarkdown, PullRequestMarkdownContext } from "./PullRequestMarkdown";

const requested = vi.hoisted(() => [] as Array<AssetResource | null>);
const assetUrl = vi.hoisted(() => ({ state: { _tag: "Loading" } as AssetUrlState }));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (_environmentId, resource) => {
    requested.push(resource);
    return assetUrl.state;
  },
}));

function setup() {
  requested.length = 0;
  assetUrl.state = { _tag: "Loading" };
}

async function renderBody(
  host: string,
  options: { lineBreaks?: boolean; repository?: string; text?: string } = {},
) {
  const { repository = null, text = "first line\nsecond line", ...props } = options;
  const context = {
    extensions: {},
    lineBreaks: sourceControlClients.get(host).hardLineBreaks ?? false,
    threadRef: null,
    repository,
  };
  return render(
    <PullRequestMarkdownContext value={context}>
      <PullRequestMarkdown
        text={text}
        cwd="/repo"
        environmentId={EnvironmentId.make("local")}
        {...props}
      />
    </PullRequestMarkdownContext>,
  );
}

it.each(["github"])("%s breaks a single newline", async (host) => {
  await using screen = await renderBody(host);
  await expect.element(screen.getByText(/first line/)).toBeInTheDocument();
  expect(screen.container.querySelectorAll("p br")).toHaveLength(1);
});

it.each(["gitlab"])("%s joins a single newline", async (host) => {
  await using screen = await renderBody(host);
  await expect.element(screen.getByText(/first line/)).toBeInTheDocument();
  expect(screen.container.querySelectorAll("p br")).toHaveLength(0);
});

it("keeps issue and PR paths out of the viewer's workspace", async () => {
  setup();
  const environmentId = EnvironmentId.make("local");
  await using screen = await render(
    <PullRequestMarkdown
      text={[
        "Check `~/.agents/skills` and `~/.cursor/skills`, then /tmp/example.ts.",
        "[local](src/main.ts) and [online](https://example.com/docs)",
        "![screenshot](./shot.png)",
      ].join("\n\n")}
      cwd="/repo"
      environmentId={environmentId}
      threadRef={{ environmentId, threadId: ThreadId.make("review") }}
    />,
  );
  await expect.element(screen.getByRole("link", { name: "online" })).toBeInTheDocument();
  expect(screen.container.textContent).toContain(
    "Check ~/.agents/skills and ~/.cursor/skills, then /tmp/example.ts.",
  );
  expect(screen.container.querySelectorAll("a")).toHaveLength(1);
  expect(requested.some((resource) => resource?._tag === "media-file")).toBe(false);
});

it("loads the body's host media in the pull request's repository, not the checkout's", async () => {
  setup();
  const image = "https://github.com/user-attachments/assets/7195f963-51a9-4331-be74-3e06be760422";
  const video = "https://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456";
  await using _screen = await renderBody("github", {
    repository: "enterprise/private",
    text: `![shot](${image})\n\n${video}`,
  });
  await vi.waitFor(() =>
    expect(requested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cwd: "/repo",
          url: expect.stringContaining("7195f963"),
          repository: "enterprise/private",
        }),
        expect.objectContaining({
          cwd: "/repo",
          url: expect.stringContaining("2f8c1a90"),
          repository: "enterprise/private",
        }),
      ]),
    ),
  );
});

// Every source the page is handed, kept after the player swaps a video that fails to load for a notice.
function watchSources() {
  const seen: string[] = [];
  const record = (node: Node) => {
    if (!(node instanceof Element)) return;
    for (const element of [node, ...node.querySelectorAll("[src]")]) {
      const src = element.getAttribute("src");
      if (src) seen.push(src);
    }
  };
  const observer = new MutationObserver((records) => {
    for (const change of records) {
      if (change.type === "attributes") record(change.target);
      else change.addedNodes.forEach(record);
    }
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"],
  });
  return {
    naming: (text: string) => seen.filter((src) => src.includes(text)),
    [Symbol.dispose]: () => observer.disconnect(),
  };
}

// The gate remembers loaded media for the whole module, so each test uses its own URLs.
it("holds a video from a site no forge claims until the user loads it", async () => {
  setup();
  using sources = watchSources();
  const video = "https://videos.example.com/held/demo.mp4";
  await using screen = await renderBody("github", { text: `Before\n\n${video}\n\nAfter` });
  await expect.element(screen.getByText("After")).toBeInTheDocument();
  expect(sources.naming("videos.example.com")).toEqual([]);
  expect(screen.container.textContent).toContain("Pull request video from videos.example.com");

  await userEvent.click(screen.getByRole("button", { name: "Load image from videos.example.com" }));
  await vi.waitFor(() => expect(sources.naming("videos.example.com")).toContain(video));
});

it("holds a forge video the server cannot fetch until the user loads it", async () => {
  setup();
  assetUrl.state = { _tag: "Failure" };
  using sources = watchSources();
  await using screen = await renderBody("github", {
    text: "https://raw.githubusercontent.com/owner/repo/main/held-demo.mp4",
  });
  await vi.waitFor(() => expect(requested).not.toEqual([]));
  expect(sources.naming("held-demo")).toEqual([]);
  expect(screen.container.textContent).toContain(
    "Pull request video from raw.githubusercontent.com",
  );

  await userEvent.click(
    screen.getByRole("button", { name: "Load image from raw.githubusercontent.com" }),
  );
  await vi.waitFor(() => expect(sources.naming("held-demo")).not.toEqual([]));
});

it("plays a forge video the server fetched without asking", async () => {
  setup();
  assetUrl.state = {
    _tag: "Success",
    url: "/api/assets/signed/clip.mp4",
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
  using sources = watchSources();
  await using screen = await renderBody("github", {
    text: "https://raw.githubusercontent.com/owner/repo/main/fetched-demo.mp4",
  });
  await vi.waitFor(() => expect(sources.naming("/api/assets/signed/clip.mp4")).not.toEqual([]));
  expect(screen.container.textContent).not.toContain("Always load from this site");
});

it("loads later videos from a site the user always allows", async () => {
  setup();
  const body = (name: string) => `https://clips.example.com/${name}.mp4`;
  await using _allowedHosts = {
    [Symbol.asyncDispose]: () => updateClientSettings({ remoteImageAllowedHosts: [] }),
  };
  using sources = watchSources();
  await using screen = await renderBody("github", { text: body("first") });
  expect(sources.naming("clips.example.com")).toEqual([]);
  await userEvent.click(screen.getByRole("button", { name: "Always load from this site" }));
  await vi.waitFor(() => expect(sources.naming("clips.example.com")).toContain(body("first")));
  expect(getClientSettings().remoteImageAllowedHosts).toEqual(["clips.example.com"]);

  await screen.rerender(
    <PullRequestMarkdownContext
      value={{ extensions: {}, lineBreaks: false, threadRef: null, repository: null }}
    >
      <PullRequestMarkdown
        text={body("second")}
        cwd="/repo"
        environmentId={EnvironmentId.make("local")}
      />
    </PullRequestMarkdownContext>,
  );
  await vi.waitFor(() => expect(sources.naming("second")).toContain(body("second")));
  expect(screen.container.textContent).not.toContain("Always load from this site");
});

it("decodes a media link label's character references as the host does", async () => {
  await using screen = await renderBody("github", {
    text: "[Fix &amp; demo](https://example.com/shot.png)",
  });
  // V3 Studio holds a remote image until the user loads it; the gate names it by its label.
  await expect.element(screen.getByText("Fix & demo from example.com")).toBeInTheDocument();
});
