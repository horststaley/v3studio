import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { StudioPage } from "@t3tools/contracts/studio";
import * as Schema from "effect/Schema";

const isEnvironmentId = Schema.is(EnvironmentId);
const isPage = Schema.is(StudioPage);

/** What the apps call each page. */
export const SETTINGS_PAGE_NAMES: Readonly<Record<StudioPage, string>> = {
  general: "General",
  appearance: "Appearance",
  chat: "Chat",
  diffs: "Diffs & pull requests",
  keybindings: "Keybindings",
  threads: "Threads",
  providers: "Providers",
  "source-control": "Source control & issues",
  worktrees: "Worktrees",
  projects: "Projects",
  connections: "Environments",
  access: "Sharing & access",
  logins: "Logins",
  secrets: "Secrets",
  tools: "Tools",
  maintenance: "Maintenance",
  labs: "Labs",
  about: "About",
  archived: "Archive",
  voice: "Voice",
  browser: "Browser",
  devices: "Devices",
  "scheduled-tasks": "Scheduled tasks",
  workflows: "Workflows",
  diagnostics: "Diagnostics",
  usage: "Usage",
};

export interface SettingsPageLink {
  readonly environmentId: EnvironmentId;
  readonly page: StudioPage;
  /** The project whose workflow settings the page opens at. */
  readonly project?: string;
  /** The part of the page to show, which the phone has as a page of its own. */
  readonly section?: "notifications";
}

const PREFIX = "/settings/";

/** A relative link to one settings page of a server, as the web app's own route spells it. */
export const settingsPageHref = ({
  environmentId,
  page,
  project,
  section,
}: SettingsPageLink): string =>
  `${PREFIX}${page}?${new URLSearchParams({
    machine: environmentId,
    ...(project === undefined ? {} : { entry: project }),
  })
    .toString()
    // A bare parenthesis would end the Markdown link it is in.
    .replaceAll("(", "%28")
    .replaceAll(")", "%29")}${section === undefined ? "" : `#${section}`}`;

/** The page a `settingsPageHref` opens. Without its server it may be a path in someone's project. */
export function parseSettingsPageHref(href: string): SettingsPageLink | null {
  if (!href.startsWith(PREFIX)) return null;
  const [page = "", query = ""] = href.slice(PREFIX.length).split("?", 2);
  const [search = "", section] = query.split("#", 2);
  const params = new URLSearchParams(search);
  const environmentId = params.get("machine");
  const project = params.get("entry");
  if (!isPage(page) || !isEnvironmentId(environmentId)) return null;
  return {
    environmentId,
    page,
    ...(project ? { project } : {}),
    ...(section === "notifications" ? { section } : {}),
  };
}
