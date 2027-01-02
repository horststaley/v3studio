// Keeps what t3-lite removed from phoning home from coming back, and makes new outbound hosts visible.
// Ids such as T1 or O5 are entries in docs/privacy/outbound-connections.md. No dependencies, so CI can run
// it before installing anything.

export interface SourceTree {
  readonly paths: ReadonlyArray<string>;
  /** A text file's contents; undefined for a missing or binary file. */
  readonly read: (path: string) => string | undefined;
}

export interface Finding {
  readonly audit: string;
  readonly message: string;
  readonly path?: string;
  readonly line?: number;
}

export const INVENTORY_PATH = "docs/privacy/outbound-hosts.json";
export const AUDIT_PATH = "docs/privacy/outbound-connections.md";
const LOCKFILE_PATH = "pnpm-lock.yaml";

// The code the fork's apps, CLI and install scripts are built from. Tests, build scripts, the marketing site,
// codegen schemas and vendored third-party sources are left out.
const SHIPPED = [
  /^apps\/(server|web|desktop|mobile)\/src\//,
  /^apps\/mobile\/(modules|plugins)\//,
  /^apps\/mobile\/(app\.config|index)\.ts$/,
  /^apps\/mobile\/assets\//,
  /^apps\/mobile\/[^/]+\.css$/,
  /^apps\/desktop\/(resources|gnome-extension)\//,
  /^apps\/server\/resources\//,
  /^apps\/web\/(index|epub-preview)\.html$/,
  /^apps\/web\/public\//,
  /^packages\/[^/]+\/src\//,
  /^native\//,
  /^scripts\/install\.(sh|ps1)$/,
  // Copied into the published npm package by scripts/build-npm-launcher.ts.
  /^scripts\/npm-launcher\//,
  // The hosted web app's routes, which Vercel serves.
  /^apps\/web\/vercel\.ts$/,
  // Release builds read their relay URL and Clerk ids from it.
  /^\.env\.example$/,
  // Build configs whose `define`s and profile env write values into the shipped bundles.
  /^apps\/(server|web|desktop)\/vite\.config\.ts$/,
  /^apps\/mobile\/eas\.json$/,
  // Reads the public config (relay URL, Clerk ids) the Vite configs write into the bundles.
  /^scripts\/lib\/public-config\.ts$/,
  // The rebrand the Vite configs and the mobile Babel config apply to the shipped bundles.
  /^(scripts\/lib\/brand\.ts|apps\/mobile\/babelRebrand\.js)$/,
  // Theme data the app imports, and the Clerk theme app.config.ts passes to Clerk.
  /^apps\/mobile\/(generated-uniwind-default-theme-variables|clerk-theme)\.json$/,
  /^\.github\/triage\//,
  // The license notices the web, desktop and mobile builds bundle: their config and SPDX texts.
  /^third-party-licenses(\.config\.json$|\/)/,
];
const NOT_SHIPPED = [
  /\.(test|spec|browser\.test)\.[cm]?[jt]sx?$/,
  /\.(stories|testkit)\.[jt]sx?$/,
  /^apps\/mobile\/modules\/[^/]+\/scripts\//,
  /\.(gradle|gradle\.kts|podspec)$/,
  /\/(test|tests|__tests__|__mocks__|testkit|testing|testUtils|fixtures|__fixtures__|Vendor)\//,
  /\.setup\.[cm]?[jt]s$/,
  /^packages\/[^/]+-testing\//,
  /(^|\/)test-fixtures\.[cm]?[jt]sx?$/,
  /\.(test-support|testFixtures|fixtures?|testing)\.[cm]?[jt]sx?$/,
  /\/testFixtures\//,
  /Test(Harness|Fixtures|Formats|Helpers|Utils)\.[cm]?[jt]sx?$/,
  /(^|\/)(test\.c|[^/]*_tests?\.rs)$/,
  /^native\/libghostty-vt\//,
  /(^|\/)Cargo\.lock$/,
  // Notices and READMEs beside the code; the triage playbook is the one document the app reads.
  /^(?!\.github\/triage\/).*\.md$/,
];

/** The native modules' and crates' own dependency manifests, which pnpm-lock.yaml doesn't cover. */
export const NATIVE_MANIFEST =
  /^(apps|native|packages)\/(.+\.gradle(\.kts)?|.+\.podspec|(.+\/)?(Podfile|Package\.swift|Cargo\.toml))$/;

// A vendored library's license is bundled as its notice even though its code is left out.
const LICENSE_FILE = /(^|\/)(LICENSE|LICENCE|NOTICE|COPYING|THIRD_PARTY_NOTICES)(\.[\w.-]+)?$/;

export function isShippedSource(path: string): boolean {
  return (
    SHIPPED.some((re) => re.test(path)) &&
    (LICENSE_FILE.test(path) || !NOT_SHIPPED.some((re) => re.test(path)))
  );
}

// An absolute URL of any scheme (`https:`, `wss:`, `grpc:`, `redis:`...), or a protocol-relative one, with or
// without a user part (`https://<key>@o1.ingest.sentry.io/2`, `http://user:pass@proxy.example.org`); labels
// built at run time (`https://${org}.visualstudio.com`, `https://logs.${region}.amazonaws.com`, a shell's
// `$REGION.` or PowerShell's `$env:REGION.`) leave the literal domain after the last of them.
const HOST_IN_URL =
  /(?:\b[a-z][a-z0-9+.-]*:|(?<=["'`(=][ \t]*))\/\/(?:[^\s/?#@"'`]*@)?(?:[\w.-]*\$(?:\{[^}]*\}|(?:env:)?\w+)[\w-]*\.)*([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:[a-z]{2,}|xn--[a-z0-9-]+|[0-9]{1,3}))(?![a-z0-9-])/gi;

// A whole quoted string that is a host name (`"region1.v2.argotunnel.com"`, `'cursor.com/assets/'`). Only the
// listed top-level domains count, leaving out ones that are common names in code (`.run`, `.link`, `.so`, `.host`,
// `.store`, `.info`, `.email`, `.top`, `.at`, `.cc`), so `"cli.update.run"` or `"user.email"` don't; reverse-DNS
// ids such as `"com.t3tools.t3code"` are skipped.
const BARE_HOST =
  /["'`]((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|org|net|io|dev|ai|sh|app|co|codes|chat|gg|xyz|me|cloud|tech|to|us|uk|de|fr|jp|tv|ly|fm|page|site|cafe|horse|biz|online|live|pro|eu|ca|au|in|nl|ru|br|cn|ch|se|no|es|it|pl|be|dk|fi|nz|kr|tw|hk|sg|ws|is|im|network|systems|services|space|world|zone|works|digital|tools|software|ninja|club|blog|news|team|studio|land|social|global|one|icu|vip|fun|art))(?::\d+)?(?=["'`/])/gi;
const REVERSE_DNS = /^(com|org|net|io)\./;
// A whole quoted string that is an IPv4 address, such as `"8.8.8.8"` or `"9.9.9.9:53"`.
const BARE_ADDRESS = /["'`](\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?=["'`/])/g;
// An IPv6 address in a URL's brackets, or quoted on its own (with or without brackets and a port).
const IPV6_IN_URL =
  /(?:\b[a-z][a-z0-9+.-]*:|(?<=["'`(=][ \t]*))\/\/(?:[^\s/?#@"'`]*@)?\[([0-9a-f:.]+)\]/gi;
const BARE_IPV6 =
  /["'`]\[?([0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?:\.\d{1,3}){0,3})\]?(?::\d+)?(?=["'`/])/gi;

// Four numbers that can't be an IPv4 address, such as the version `"158.0.812.88"`, aren't a host.
const isDottedQuad = (host: string) => /^\d+(\.\d+){3}$/.test(host);

/** An IPv6 address's eight groups, or undefined for a string that isn't one (a time such as `12:30:45`). */
function ipv6Groups(host: string): Array<number> | undefined {
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  let text = host;
  if (dotted !== null) {
    const [a, b, c, d] = dotted.slice(2).map(Number) as [number, number, number, number];
    if (Math.max(a, b, c, d) > 255) return undefined;
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] === "" ? [] : halves[0]!.split(":");
  const tail = halves.length === 1 || halves[1] === "" ? [] : halves[1]!.split(":");
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (halves.length === 2 && fill < 1) return undefined;
  const parts = [...head, ...Array.from({ length: fill }, () => "0"), ...tail];
  if (parts.length !== 8 || !parts.every((part) => /^[0-9a-f]{1,4}$/.test(part))) return undefined;
  return parts.map((part) => parseInt(part, 16));
}

/** Each host named in `text`, lowercased, with where it starts: absolute URLs' hosts and quoted bare host names. */
function hostMatches(text: string): Array<{ host: string; index: number }> {
  const urls = Array.from(text.matchAll(HOST_IN_URL), (match) => ({
    host: match[1]!.toLowerCase(),
    index: match.index,
  }));
  const bare = Array.from(text.matchAll(BARE_HOST), (match) => ({
    host: match[1]!.toLowerCase(),
    index: match.index,
  })).filter(({ host }) => !REVERSE_DNS.test(host));
  const addresses = Array.from(text.matchAll(BARE_ADDRESS), (match) => ({
    host: match[1]!,
    index: match.index,
  }));
  const ipv6 = [...text.matchAll(IPV6_IN_URL), ...text.matchAll(BARE_IPV6)]
    .map((match) => ({ host: match[1]!.toLowerCase(), index: match.index }))
    .filter(({ host }) => ipv6Groups(host) !== undefined);
  return [...urls, ...bare, ...addresses, ...ipv6]
    .filter(
      ({ host }) => !isDottedQuad(host) || host.split(".").every((octet) => Number(octet) <= 255),
    )
    .sort((a, b) => a.index - b.index);
}

/** The hosts `text` names, lowercased, in order of appearance: absolute URLs' hosts and quoted bare host names. */
export function hostsIn(text: string): Array<string> {
  return hostMatches(text).map((match) => match.host);
}

/**
 * Addresses that aren't a third party's host: loopback, private, link-local, shared and unique-local space (local-network
 * probes, which the audit leaves out); documentation, benchmarking and multicast ranges; IPv4-mapped local addresses;
 * and the NAT64, 6to4 and Teredo translation ranges.
 */
function isLocalAddress(host: string): boolean {
  if (host.includes(":")) {
    const groups = ipv6Groups(host);
    if (groups === undefined) return false;
    const [a, b, c, , , f, g, h] = groups as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    if (groups.slice(0, 5).every((group) => group === 0) && f === 0xffff)
      return isLocalAddress(`${g >> 8}.${g & 255}.${h >> 8}.${h & 255}`);
    return (
      (groups.slice(0, 7).every((group) => group === 0) && h <= 1) ||
      (a & 0xfe00) === 0xfc00 ||
      (a & 0xffc0) === 0xfe80 ||
      (a & 0xff00) === 0xff00 ||
      (a === 0x2001 && b === 0xdb8) ||
      (a === 0x3fff && b < 0x1000) ||
      (a === 0x64 &&
        b === 0xff9b &&
        (c === 1 || groups.slice(2, 6).every((group) => group === 0))) ||
      (a === 0x2001 && b === 0) ||
      a === 0x2002
    );
  }
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)?.slice(1).map(Number);
  if (octets === undefined) return false;
  const [a, b, c] = octets as [number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

/** Names that can't reach a third party: local addresses, and the reserved example and test names. */
export function isReservedHost(host: string): boolean {
  return (
    host === "localhost" ||
    /\.(localhost|invalid|test|example|local)$/.test(host) ||
    /(^|\.)example\.(com|net|org)$/.test(host) ||
    isLocalAddress(host)
  );
}

// Guards: each fails when something t3-lite removed or switched off comes back.

type PathMatch = string | RegExp;

interface Absent {
  readonly kind: "absent";
  readonly audit: string;
  readonly what: string;
  readonly pattern: RegExp;
  /** Only these paths; default every shipped file. */
  readonly in?: PathMatch;
  readonly except?: PathMatch;
  /** Skip `//`, `/*`, `*` and `#` comment lines. */
  readonly code?: boolean;
}

interface Present {
  readonly kind: "present";
  readonly audit: string;
  readonly what: string;
  /**
   * The file to look in; a pattern, for the shipped files it matches, counted together so the code may
   * move among them; or the patch pnpm-workspace.yaml's patchedDependencies applies to a package.
   */
  readonly in: PathMatch | { readonly patchOf: string };
  readonly pattern: RegExp;
  readonly count?: number;
  /** At most this many matches: no second, ungated copy beside the gated one. */
  readonly max?: number;
}

interface NoFiles {
  readonly kind: "noFiles";
  readonly audit: string;
  readonly what: string;
  readonly under: string;
}

interface NoPackage {
  readonly kind: "noPackage";
  readonly audit: string;
  readonly what: string;
  readonly name: RegExp;
  /** Only workspaces' own dependencies, not what they bring in. */
  readonly direct?: boolean;
}

export type Guard = Absent | Present | NoFiles | NoPackage;

const optOut = (audit: string, file: string, name: string, value: string): Present => ({
  kind: "present",
  audit,
  what: `${name}=${value} in ${file.slice(file.lastIndexOf("/") + 1)}'s table`,
  in: file,
  pattern: new RegExp(`^\\s*${name}: "${value}",`, "m"),
});

const CLI_TELEMETRY = "apps/server/src/cliTelemetryOptOuts.ts";
const SPELLCHECK = "apps/desktop/src/app/DesktopSpellcheck.ts";
const CLI_UPDATE_CHECKS = "apps/server/src/cliUpdateCheckOptOuts.ts";
const PROVIDER_UPDATE_CHECKS = "packages/provider-core/src/server/instanceEnvironment.ts";
const DESKTOP_SETTINGS = "apps/desktop/src/settings/DesktopAppSettings.ts";
const DESKTOP_UPDATES = "apps/desktop/src/updates/DesktopUpdates.ts";
const CHECK_AGENTS_WEB = "apps/web/src/components/settings/CheckAgentsNowRow.tsx";
const CHECK_AGENTS_MOBILE =
  "apps/mobile/src/features/settings/SettingsEnvironmentDetailRouteScreen.tsx";
// Besides its buttons, where Check agents now's request field appears: declared, keyed and read.
const CHECK_AGENTS_PLUMBING: ReadonlyArray<readonly [string, string, RegExp]> = [
  [
    "packages/contracts/src/rpc.ts",
    "declared, optional and with no default",
    /^\s*checkForUpdates: Schema\.optional\(Schema\.Boolean\),$/gm,
  ],
  [
    "packages/client-runtime/src/state/server.ts",
    "kept apart from plain refreshes on the client",
    /^\s*input\.checkForUpdates \?\? false,$/gm,
  ],
  ["apps/server/src/ws.ts", "read by the server", /\bif \(input\.checkForUpdates === true\) \{/g],
];
// The desktop app's own updater (U1) names its check the same; each file keeps the mentions it has.
const DESKTOP_UPDATER_CHECKS: ReadonlyArray<readonly [string, number]> = [
  ["apps/desktop/src/electron/ElectronUpdater.ts", 6],
  ["apps/desktop/src/updates/DesktopUpdates.ts", 7],
  ["apps/desktop/src/updates/updatesTestHarness.ts", 3],
  ["apps/desktop/src/window/DesktopApplicationMenu.ts", 1],
];
const CLERK_MOUNTS = [
  "apps/web/src/components/clerk/BrowserManagedAuthShell.tsx",
  "apps/web/src/components/clerk/ElectronManagedAuthShell.tsx",
  "apps/mobile/src/features/cloud/CloudAuthProvider.tsx",
];

const PULL_REQUEST_MARKDOWN = "apps/web/src/components/pullRequest/PullRequestMarkdown.tsx";

const exactPaths = (paths: ReadonlyArray<string>) =>
  new RegExp(`^(${paths.map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`);

// The files that name upstream's hosted app, and how often: its definition, link recognition (thread, prompt,
// pairing, desktop and mobile link handling, and the hosts a dispatcher's browser refuses), the MCP OAuth
// fallback and the cloud public config. One more
// mention, a link built across lines included, is a new use to review.
export const HOSTED_APP_URL_USES: Readonly<Record<string, number>> = {
  "packages/shared/src/connectAuth.ts": 1,
  "packages/shared/src/threadLinks.ts": 3,
  "packages/shared/src/promptLinks.ts": 2,
  "apps/web/src/hostedPairing.ts": 2,
  "apps/web/src/components/desktop/DesktopWebLinkCoordinator.tsx": 2,
  "apps/server/src/auth/mcpOAuthHttp.ts": 2,
  "apps/server/src/cloud/publicConfig.ts": 3,
  "apps/server/src/preview/DispatcherBrowser.ts": 2,
  "apps/mobile/src/App.tsx": 2,
};

// The files that write a URL of upstream's hosted app (stable, latest or nightly), and how often: its
// definition, link recognition (the mobile composer, the provider sign-in return), the nightly approval page and
// the web deployment's routing. A thread or prompt link written out with the address is a new use.
export const HOSTED_APP_LITERAL_USES: Readonly<Record<string, number>> = {
  "packages/shared/src/connectAuth.ts": 1,
  "packages/shared/src/providerAuthReturnUrl.ts": 1,
  "apps/server/src/cloud/publicConfig.ts": 1,
  "apps/web/vercel.ts": 2,
  "apps/mobile/modules/t3-composer-editor/android/src/main/java/expo/modules/t3composereditor/T3ComposerEditorModule.kt": 1,
  "apps/mobile/modules/t3-composer-editor/ios/T3ComposerEditorModule.swift": 1,
};

/** Guards that keep `pattern` to the files that match it today, each no more often than it does now. */
const keptTo = (
  audit: string,
  name: string,
  pattern: RegExp,
  uses: Readonly<Record<string, number>>,
): Array<Guard> => [
  {
    kind: "absent",
    audit,
    what: `${name} named outside the files that recognize its links or configure it`,
    except: exactPaths(Object.keys(uses)),
    pattern,
    code: true,
  },
  ...Object.entries(uses).map(([path, max]): Guard => ({
    kind: "present",
    audit,
    what: `${name} named in ${path} only where it already was`,
    in: path,
    pattern: new RegExp(pattern.source, "g"),
    count: 0,
    max,
  })),
];

// The preview browser's files, which the session guard leaves out, and how often they name webPreferences: one
// more set of them, whose partition the line-by-line checks can miss, may make a new session.
export const PREVIEW_WEB_PREFERENCES_USES: Readonly<Record<string, number>> = {
  "apps/desktop/src/preview/BrowserSession.ts": 0,
  "apps/desktop/src/ipc/methods/preview.ts": 1,
  "apps/desktop/src/electron/ElectronWindow.ts": 11,
};

// Settings are wire contracts, so their schemas live in packages/contracts.
const CONTRACTS = /^packages\/contracts\/src\//;

/** Guards that keep a setting the fork turned off off: its schema's default, and no code turning it on. */
const offByDefault = (audit: string, setting: string, what: string): Array<Guard> => [
  {
    kind: "present",
    audit,
    what: `${what} off by default (${setting})`,
    in: CONTRACTS,
    pattern: new RegExp(
      `\\b${setting}: Schema\\.Boolean\\.pipe\\(\\s*Schema\\.withDecodingDefault\\(Effect\\.succeed\\(false\\)\\),?\\s*\\),`,
    ),
  },
  {
    kind: "absent",
    audit,
    what: `${what} turned on in code (${setting})`,
    pattern: new RegExp(`\\b${setting}\\s*(:|(?:\\?\\?|\\|\\|)?=|\\?\\?|\\|\\|)\\s*true\\b`),
    code: true,
  },
];

// Where the web app and the mobile app call the remote image gate (not where they define it), and how
// often: one fewer is a view that may load remote images without asking. A new view needs its own call.
const WEB_IMAGE_GATE_USES =
  /<RemoteImageGate\b|(?<!function )\bremoteImageMayLoad\(|(?<!function )\bremoteImageHost\(/g;
export const WEB_IMAGE_GATE_USE_COUNT = 8;
const MOBILE_IMAGE_GATE_USES =
  /(?<!function )\buseRemoteImageMayLoad\(\)|<RemoteImagesBar\b|(?<!function )\bremoteImageHost\(/g;
const MOBILE_IMAGE_GATE_USE_COUNT = 20;
// Where the mobile app hands the gate's answer, `mayLoad`, to a helper that decides with it.
const MOBILE_IMAGE_GATE_HANDOFFS =
  /\b(?:modelChipIcon|modelChipIconUri)\(model, mayLoad\)|\bresolvePreviewUri\(item, controller\.signal, mayLoad\)|\bpresentation\(\s*url,\s*\{[^}]*\},\s*mayLoad,?\s*\)|\bmarkdownWithHeldBackVideoText\(markdown, mayLoad\)|\bmessageImageGallery\(\s*entry\.message,\s*\{[^}]*\},\s*mayLoad,?\s*\)/g;
const MOBILE_IMAGE_GATE_HANDOFF_COUNT = 12;

const SERVER_PUBLIC_CONFIG = "apps/server/src/cloud/publicConfig.ts";
// The server's switch, in a module of its own so the CLI reads it without loading the config.
const SERVER_CONNECT_SWITCH = "apps/server/src/cloud/hasCloudPublicConfig.ts";
const CONNECT_WORKFLOWS = [
  "deploy-relay.yml",
  "relay-preview.yml",
  "relay-preview-cleanup.yml",
  "desktop-macos-preview.yml",
  "desktop-macos-preview-publish.yml",
];

// V3 Studio has no T3 Connect (GEN-33): no build or server turns it on, whatever settings it's given. Its internal
// modules stay in the source, unused, so the weekly sync keeps merging; these keep every way of switching it on shut.
const CONNECT_REMOVED: ReadonlyArray<Guard> = [
  {
    kind: "present",
    audit: "C1",
    what: "the server's relay URL setting replaced by a config that always fails",
    in: SERVER_PUBLIC_CONFIG,
    pattern: /^export const relayUrlConfig: Config\.Config<string> = connectRemoved;$/m,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the CLI's Clerk sign-in setting replaced by a config that always fails",
    in: SERVER_PUBLIC_CONFIG,
    pattern:
      /^export const cloudCliOAuthConfig: Config\.Config<CloudCliOAuthConfig> = connectRemoved;$/m,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the config that always fails, with no setting read",
    in: SERVER_PUBLIC_CONFIG,
    pattern:
      /^const connectRemoved = Config\.fail\(\s*new ConfigProvider\.SourceError\(\{ message: "[^"]*" \}\),?\s*\);$/m,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the server's T3 Connect config switch set off",
    in: SERVER_CONNECT_SWITCH,
    pattern: /^export const hasCloudPublicConfig = false;$/m,
  },
  {
    kind: "absent",
    audit: "C1",
    what: "the server's T3 Connect switch defined anywhere but its own module",
    pattern: /\b(?:const|let|var) hasCloudPublicConfig\b|\bhasCloudPublicConfig\s*=(?!=)/,
    except: SERVER_CONNECT_SWITCH,
    code: true,
  },
  {
    kind: "absent",
    audit: "C1",
    what: "a relay URL or Clerk setting read by the server's own config factories outside tests",
    pattern: /(?<!function )\bmake(RelayUrlConfig|CloudCliOAuthConfig)\(/,
    code: true,
  },
  {
    kind: "absent",
    audit: "C1",
    what: "a relay URL or Clerk setting read from the environment",
    pattern:
      /\bprocess\.env(\.|\[\s*["'`])(VITE_|EXPO_PUBLIC_)?(T3CODE_RELAY_URL|(T3CODE_)?CLERK_)|\bConfig\.\w+\(\s*["'`](VITE_|EXPO_PUBLIC_)?(T3CODE_RELAY_URL|(T3CODE_)?CLERK_)/,
    except: SERVER_PUBLIC_CONFIG,
    code: true,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the relay URL and Clerk settings dropped from what builds get",
    in: "scripts/lib/public-config.ts",
    pattern:
      /^const CONNECT_SETTING = \/\^\(\(VITE_\)\?T3CODE_RELAY_URL\|\(T3CODE\|VITE\|EXPO_PUBLIC\)_CLERK_\\w\+\)\$\/;$[\s\S]*\.filter\(\s*\(\[name\]\) => !CONNECT_SETTING\.test\(name\),?\s*\)/m,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the relay URL and Clerk settings taken out of the build's own environment",
    in: "scripts/lib/public-config.ts",
    pattern:
      /^ {2}for \(const name of Object\.keys\(process\.env\)\) \{\n {4}if \(CONNECT_SETTING\.test\(name\)\) delete process\.env\[name\];\n {2}\}$/m,
  },
  {
    kind: "absent",
    audit: "C1",
    what: "a relay URL or Clerk setting in .env.example",
    in: ".env.example",
    pattern:
      /^\s*(VITE_|EXPO_PUBLIC_)?(T3CODE_RELAY_URL|(T3CODE_)?CLERK_\w*)\s*=|relay\.t3\.codes|clerk\.t3\.codes|\bpk_(live|test)_/,
  },
  {
    kind: "present",
    audit: "C1",
    what: "T3 Connect refused by every running server's policy",
    in: "apps/server/src/policy/ManagedPolicy.ts",
    pattern: /^ {2}return ManagedPolicy\.of\(\{ \.\.\.policy, connectRemoved: true \}\);$/m,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the policy's Connect check refusing a server marked connectRemoved",
    in: "apps/server/src/policy/managedLimits.ts",
    pattern:
      /^export const allowsConnect = \(policy: PolicyDocument\) =>\s*policy\.connectRemoved !== true &&/m,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the relay's users reading no stored link without Connect",
    in: "apps/server/src/server.ts",
    pattern:
      /\b(AgentAwarenessRelay|HeldHooksWaker|RelayDeliveryProof|ConnectReachability)\.layer\.pipe\(Layer\.provide\(layerSecretsWithoutConnect\)\)/g,
    count: 4,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the relay client without Connect reporting cloudflared missing instead of running it",
    in: "apps/server/src/server.ts",
    pattern:
      /^ {10}resolve: Effect\.succeed\(\{ status: "missing", version: RelayClient\.CLOUDFLARED_VERSION \}\),$/m,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the scheduled tasks' relay webhook URL built from no stored link without Connect",
    in: "apps/server/src/server.ts",
    pattern:
      /^const layerScheduledTaskWebhookOrigin = Layer\.effect\([\s\S]*?^\)\.pipe\(Layer\.provide\(layerSecretsWithoutConnect\)\);$/m,
  },
  {
    kind: "present",
    audit: "C1",
    what: "every stored relay setting in the set a server without Connect hides",
    in: "apps/server/src/cloud/secretsWithoutConnect.ts",
    pattern:
      /^const CONNECT_SECRETS: ReadonlySet<string> = new Set\(\[(?=[^\]]*\bRELAY_URL_SECRET,)(?=[^\]]*\bRELAY_ISSUER_SECRET,)(?=[^\]]*\bRELAY_ENVIRONMENT_CREDENTIAL_SECRET,)(?=[^\]]*\bPUBLISH_AGENT_ACTIVITY_SECRET,)(?=[^\]]*\bHOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,)(?=[^\]]*\bCLOUD_ENDPOINT_RUNTIME_CONFIG,)(?=[^\]]*\bCLOUD_MINT_PUBLIC_KEY,)[^\]]*\]\);$/m,
  },
  {
    kind: "present",
    audit: "C1",
    what: "stored relay settings hidden from a server without Connect",
    in: "apps/server/src/cloud/secretsWithoutConnect.ts",
    pattern: /^ {8}if \(CONNECT_SECRETS\.has\(name\)\) return Option\.none<Uint8Array>\(\);$/m,
  },
  {
    kind: "absent",
    audit: "C1",
    what: "a server marked as allowed T3 Connect",
    pattern: /\bconnectRemoved\s*(:|=)\s*(false|undefined)\b/,
    code: true,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the CLI's connect command added only where tests ask for it",
    in: "apps/server/src/binCli.ts",
    pattern:
      /^function makeSubcommandEntries\(\s*cloudEnabled: boolean,\s*\)[\s\S]*\.\.\.\(cloudEnabled\s*\?\s*\[\s*\{\s*name: "connect",[^}]*\bm\.connectCommand\),?\s*\},?\s*\]\s*:\s*\[\]\),[\s\S]*\bbuildCli\(\{\s*cloudEnabled = hasCloudPublicConfig,[\s\S]*\bmakeSubcommandEntries\(cloudEnabled\)/m,
  },
  {
    kind: "absent",
    audit: "C1",
    what: "a connect command outside T3 Connect's own CLI module",
    pattern: /\bCommand\.make\(\s*["'`]connect["'`]/,
    except: "apps/server/src/cli/up.ts",
    code: true,
  },
  { kind: "noFiles", audit: "C1", what: "T3 Tools' relay service", under: "infra/relay/" },
  ...CONNECT_WORKFLOWS.map((name): NoFiles => ({
    kind: "noFiles",
    audit: "C1",
    what: `the relay or macOS preview workflow ${name}`,
    under: `.github/workflows/${name}`,
  })),
  {
    kind: "present",
    audit: "C2",
    what: "the desktop app's script sources without Clerk or Cloudflare's Turnstile",
    in: "apps/desktop/src/electron/ElectronProtocol.ts",
    pattern: /^ {2}const scriptSources = \["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'"\];$/m,
  },
  {
    kind: "absent",
    audit: "C2",
    what: "Cloudflare's Turnstile, which only Clerk's sign-in loads",
    pattern: /challenges\.cloudflare\.com/,
  },

  // What users saw of T3 Connect, and the SDKs only it used, left out of what ships (GEN-33).
  ...(
    ["apps/web/package.json", "apps/desktop/package.json", "apps/mobile/package.json"] as const
  ).map((file): Present => ({
    kind: "present",
    audit: "C2",
    what: "the Clerk SDK kept out of the app's runtime dependencies",
    in: file,
    pattern: /^ {2}"dependencies": \{(?![^}]*"@clerk\/)[^}]*\}/m,
  })),
  {
    kind: "present",
    audit: "C2",
    what: "the web build resolving the Clerk SDK to its stand-in",
    in: "apps/web/vite.config.ts",
    pattern:
      /command === "build"\s*\?\s*\[\s*\{\s*find: \/\^@clerk\\\/\(react\|electron\\\/react\|electron\\\/passkeys\)\$\/,\s*replacement: NodeURL\.fileURLToPath\(\s*new URL\("\.\/src\/cloud\/clerkRemoved\.tsx", import\.meta\.url\),?\s*\),/,
  },
  {
    kind: "present",
    audit: "C2",
    what: "the desktop bundles resolving the Clerk SDK to its stand-in",
    in: "apps/desktop/vite.config.ts",
    pattern: /^ {6}plugins: \[(rawAssets, )?clerkRemoved\(\)(, rebrandPlugin\(\))?\],$/gm,
    count: 2,
  },
  {
    kind: "present",
    audit: "C2",
    what: "the desktop stand-in for the Clerk SDK resolving every @clerk/electron import",
    in: "apps/desktop/vite.config.ts",
    pattern:
      /return \/\^@clerk\\\/electron\(\\\/\|\$\)\/\.test\(id\)\s*\?\s*NodeURL\.fileURLToPath\(new URL\("\.\/src\/app\/clerkRemoved\.ts", import\.meta\.url\)\)/,
  },
  {
    kind: "present",
    audit: "C2",
    what: "the desktop preload check failing on Clerk's bridge",
    in: "apps/desktop/scripts/verify-preload-bundle.mjs",
    pattern:
      /const clerkGlobals = \[\.\.\.exposedGlobals\.keys\(\)\]\.filter\(isClerkGlobal\);\s*if \(clerkGlobals\.length > 0\) \{\s*throw new Error\(/,
  },
  {
    kind: "absent",
    audit: "C2",
    what: "Clerk's passkey binaries staged into the desktop app",
    in: "scripts/build-desktop-artifact.ts",
    pattern: /\bstageClerkPasskeyNativeBinaries\b/,
    code: true,
  },
  {
    kind: "present",
    audit: "C2",
    what: "the mobile app resolving @clerk/expo to its stand-in",
    in: "apps/mobile/metro.base.js",
    pattern:
      /matches: \(moduleName\) => \/\^@clerk\\\/expo\(\\\/\|\$\)\/\.test\(moduleName\),\s*filePath: path\.join\(__dirname, "src", "features", "cloud", "clerkRemoved\.tsx"\),/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "the Android app resolving expo-notifications to its stand-in",
    in: "apps/mobile/metro.base.js",
    pattern:
      /matches: \(moduleName, platform\) =>\s*platform === "android" && moduleName === "expo-notifications",\s*filePath: path\.join\(\s*__dirname,\s*"src",\s*"features",\s*"agent-awareness",\s*"expoNotificationsRemoved\.ts",?\s*\),/,
  },
  {
    kind: "present",
    audit: "C2",
    what: "Metro taking the stand-ins before any other resolver",
    in: "apps/mobile/metro.base.js",
    pattern:
      /resolveRequest: \(context, moduleName, platform\) => \{\s*const removed = removedModules\.find\(\(module\) => module\.matches\(moduleName, platform\)\);\s*if \(removed !== undefined\) return \{ type: "sourceFile", filePath: removed\.filePath \};/,
  },
  {
    kind: "present",
    audit: "C2",
    what: "Clerk's native components kept out of iOS autolinking",
    in: "apps/mobile/package.json",
    pattern: /"ios": \{\s*"exclude": \[[^\]]*"@clerk\/expo-native-components"/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "Clerk, expo-notifications and the agent notifications module kept out of Android autolinking",
    in: "apps/mobile/package.json",
    pattern:
      /"android": \{\s*"exclude": \[(?=[^\]]*"@clerk\/expo-native-components")(?=[^\]]*"expo-notifications")(?=[^\]]*"t3-agent-notifications")[^\]]*\]/,
  },
  {
    kind: "absent",
    audit: "C2",
    what: "Clerk's config plugin, or its clerk.t3.codes domains, in the mobile app config",
    in: "apps/mobile/app.config.ts",
    pattern: /"@clerk\/expo"|clerk\.t3\.codes|relyingParty/,
    code: true,
  },
  {
    kind: "absent",
    audit: "C3",
    what: "a Google services file, which only Firebase Messaging read, in the mobile app config",
    in: "apps/mobile/app.config.ts",
    pattern: /googleServicesFile/,
    code: true,
  },
  {
    kind: "absent",
    audit: "C3",
    what: "the Agent Activity widget, which only T3 Connect's relay fed",
    in: "apps/mobile/app.config.ts",
    pattern: /name: "AgentActivity"|AgentActivityWidget\.tsx/,
    code: true,
  },
  {
    kind: "present",
    audit: "C3",
    what: "the APK build failing when Firebase Messaging is back",
    in: ".github/workflows/android-apk.yml",
    pattern:
      /if grep -q 'com\\\.google\\\.firebase:firebase-messaging' <<<"\$dependencies"; then\s*echo "::error::[^"]*"\s*exit 1/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "the APK build failing when a Firebase Messaging service is registered",
    in: ".github/workflows/android-apk.yml",
    pattern:
      /if grep -E 'com\\\.google\\\.firebase\\\.MESSAGING_EVENT\|FirebaseMessagingService' <<<"\$manifest"; then\s*echo "::error::[^"]*"\s*exit 1/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "the mobile app's notification settings left unopenable by a link without T3 Connect",
    in: "apps/mobile/src/lib/appLinking.ts",
    pattern:
      /const CLOUD_ONLY_LINK_PATH =\s*\/[^\n]*settings\\\/\(\?:[^)]*\bnotifications\b[^)]*\)/,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the guest links row shown only in builds with T3 Connect",
    in: "apps/web/src/components/settings/LabsSettingsPanel.tsx",
    pattern:
      /\{hasCloudBuildConfig\(\) &&\s*\(hasCloudPublicConfig\(\) \? <GuestLinksRowWithSignIn \/> : <GuestLinksRow \/>\)\}/,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the guest links row found by settings search only in builds with T3 Connect",
    in: "apps/web/src/components/settings/settingsSearch.ts",
    pattern: /id: "guest-links",[^}]*cloudBuildOnly: true,/,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the hosted MCP wizard opened from the command palette only in builds with T3 Connect",
    in: "apps/web/src/components/CommandPalette.tsx",
    pattern:
      /if \(hasCloudBuildConfig\(\)\)\s*actionItems\.push\(\{\s*kind: "action",\s*value: "action:use-in-another-app",/,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the hosted MCP wizard opened from Settings only in builds with T3 Connect",
    in: "apps/web/src/components/settings/AccessClientsSettings.tsx",
    pattern:
      /\{single === null \|\| !hasCloudBuildConfig\(\) \? null : \(\s*<Button\b[^>]*?\sonClick=\{\(\) => openUseInAnotherApp\(single\)\}\s*>/,
  },
  {
    kind: "absent",
    audit: "C1",
    what: "a relay scope offered or listed in the permission pickers",
    in: "packages/shared/src/authScopeOptions.ts",
    pattern: /scope: AuthRelay\w*Scope/,
    code: true,
  },
  {
    kind: "absent",
    audit: "C1",
    what: "the manual MCP approval sending users to the hidden MCP wizard",
    in: "apps/web/src/components/auth/ConnectAgentSurface.tsx",
    pattern: /Use T3 Code in another app/,
    code: true,
  },
  {
    kind: "absent",
    audit: "C1",
    what: "t3 up --connect's error naming T3 Connect",
    in: "apps/server/src/cli/up.ts",
    pattern: /userMessage: "T3 Connect/,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the mobile showcase's relay environments only in builds with T3 Connect",
    in: "apps/mobile/src/features/settings/SettingsEnvironmentsRouteScreen.tsx",
    pattern:
      /const SHOWCASE_CLOUD = SHOWCASE_ENABLED && hasCloudBuildConfig\(\);[\s\S]*= SHOWCASE_CLOUD\s*\? SHOWCASE_CONNECTED_CLOUD_ENVIRONMENTS[\s\S]*\{\.\.\.\(SHOWCASE_CLOUD\s*\?\s*\{\s*showcaseAvailableEnvironments/,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the web app offering Share with guest only in builds with T3 Connect",
    in: "apps/web/src/components/chat/guestShareAvailability.ts",
    pattern:
      /return \(\s*(?:\/\/[^\n]*\n\s*)?hasCloudBuildConfig\(\) &&\s*get\(serverEnvironment\.createGuestShare/,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the mobile thread rows offering Share with guest only in builds with T3 Connect",
    in: "apps/mobile/src/state/thread-row-permissions-atom.ts",
    pattern:
      /guestSharePermissionAtom: hasCloudBuildConfig\(\)\s*\? serverEnvironment\.createGuestShare\.permissionAtom\s*: \(\) => noGuestShareAtom,/,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the mobile app offering Share with guest only in builds with T3 Connect",
    in: "apps/mobile/src/features/threads/useCanShareWithGuest.ts",
    pattern: /return available && hasCloudBuildConfig\(\);/,
  },
  {
    kind: "absent",
    audit: "C1",
    what: "a webhook address note that points to T3 Connect",
    in: "packages/client-runtime/src/webhookAddress.ts",
    pattern: /T3 Connect/,
  },
  {
    kind: "present",
    audit: "C1",
    what: "`t3 up --connect` hidden from the CLI's help without T3 Connect",
    in: "apps/server/src/cli/up.ts",
    pattern: /\(flag\) => \(hasCloudPublicConfig \? flag : Flag\.withHidden\(flag\)\),/,
  },
  {
    kind: "present",
    audit: "C1",
    what: "`t3 auth connect-device` left out of the CLI without T3 Connect",
    in: "apps/server/src/cli/auth.ts",
    pattern: /\.\.\.\(hasCloudPublicConfig \? \[connectDeviceCommand\] : \[\]\),/,
  },
  {
    kind: "present",
    audit: "C1",
    what: "the T3 Connect policy control left out of the admin templates without T3 Connect",
    in: "apps/server/src/policy/policyTemplates.ts",
    pattern: /\.\.\.\(hasCloudPublicConfig\s*\?\s*\[\s*\{\s*id: "Connect",/,
  },
];

export const GUARDS: ReadonlyArray<Guard> = [
  // Telemetry, removed by #2.
  {
    kind: "absent",
    audit: "T1",
    what: "upstream's analytics ingest",
    pattern: /ingest\.t3\.codes/,
  },
  { kind: "absent", audit: "T1", what: "a PostHog project key", pattern: /\bphc_[A-Za-z0-9]{20,}/ },
  {
    kind: "absent",
    audit: "T1",
    what: "the analytics switches",
    pattern: /T3CODE_TELEMETRY_(ENABLED|HOST|KEY)\b/,
  },
  { kind: "absent", audit: "T1", what: "the analytics service", pattern: /\bAnalyticsService\b/ },
  { kind: "noFiles", audit: "T1", what: "the analytics code", under: "apps/server/src/telemetry/" },
  {
    kind: "absent",
    audit: "T2",
    what: "the client owner and device IDs",
    pattern: /\bclient(Owner|Device)\b/,
  },
  {
    kind: "absent",
    audit: "T3",
    what: "agent feedback reports",
    pattern: /\bt3_feedback\b|\bFeedbackService\b|\bfeedbackRequest\b/,
  },
  {
    kind: "noFiles",
    audit: "T3",
    what: "the feedback service",
    under: "apps/server/src/feedback/",
  },
  {
    kind: "absent",
    audit: "T4",
    what: "T3 Connect relay tracing",
    pattern: /\brelayTracing\b|RELAY_CLIENT_OTLP|VITE_RELAY_OTLP/,
  },
  {
    kind: "absent",
    audit: "T5",
    what: "mobile connection traces",
    pattern: /MOBILE_OTLP_TRACES|EXPO_PUBLIC_OTLP_TRACES|connectionTracesEnabled/,
  },
  {
    kind: "absent",
    audit: "T6",
    what: "mobile performance metrics and crash reports",
    pattern: /expo-observe|\/v1\/mobile\/observe/,
    // The relay's own route stays; only the app's call to it went.
    except: "packages/contracts/src/relay.ts",
  },
  { kind: "noPackage", audit: "T6", what: "expo-observe", name: /^expo-observe$/ },
  ...CLERK_MOUNTS.map((file): Present => ({
    kind: "present",
    audit: "T7",
    what: "ClerkProvider with telemetry={false}",
    in: file,
    pattern: /<ClerkProvider\b[^>]*\btelemetry=\{false\}/,
  })),
  {
    kind: "present",
    audit: "T7",
    what: "the native Clerk SDKs started with telemetry off (Android)",
    in: { patchOf: "@clerk/expo-native-components" },
    pattern: /^\+.*telemetryEnabled = false/m,
  },
  {
    kind: "present",
    audit: "T7",
    what: "the native Clerk SDKs started with telemetry off (iOS)",
    in: { patchOf: "@clerk/expo-native-components" },
    // Both of the iOS setup's branches: the keychain-error one and the normal one.
    pattern: /^\+.*telemetryEnabled: false/gm,
    count: 2,
  },
  {
    kind: "present",
    audit: "T7",
    what: "the native Clerk SDKs' telemetry turned on in a patch",
    in: { patchOf: "@clerk/expo-native-components" },
    pattern: /^\+.*telemetryEnabled\s*[:=]\s*true\b/gm,
    count: 0,
    max: 0,
  },
  {
    kind: "noPackage",
    audit: "T1",
    what: "an analytics or crash-reporting SDK",
    name: /^(posthog-.+|@posthog\/.+|@sentry\/.+|@sentry-internal\/.+|mixpanel.*|@amplitude\/.+|amplitude-js|@segment\/.+|analytics-node|@bugsnag\/.+|bugsnag.*|@firebase\/(analytics|performance)|rollbar|@rollbar\/.+|sentry-expo|logrocket.*|@datadog\/.+|dd-trace|datadog-metrics|@vercel\/analytics|@vercel\/speed-insights|expo-insights|@react-native-firebase\/(analytics|crashlytics|perf))$/,
  },
  {
    kind: "absent",
    audit: "T1",
    what: "an analytics or crash-reporting SDK in a native module or crate",
    in: NATIVE_MANIFEST,
    pattern:
      /com\.google\.firebase:firebase-(analytics|crashlytics|perf)|io\.sentry:|com\.bugsnag|com\.datadoghq|com\.mixpanel|com\.amplitude|com\.posthog|com\.segment\.analytics|com\.segment:|["'](Sentry[\w-]*|Segment|Analytics|PostHog|Mixpanel[\w-]*|Amplitude[\w-]*|Bugsnag[\w-]*|Datadog\w*|Firebase(Analytics|Crashlytics|Performance)\w*|Firebase(?=["'])|Firebase\/(Analytics\w*|Crashlytics|Performance|Core))["'/]|^\s*(\[[^\]\n]*\.)?(sentry|posthog|bugsnag|datadog|mixpanel|amplitude|segment)[\w.-]*\]?\s*(=|$)|\bpackage\s*=\s*["'](sentry|posthog|bugsnag|datadog|mixpanel|amplitude|segment)[\w.-]*["']/,
    code: true,
  },
  {
    kind: "noPackage",
    audit: "T1",
    what: "Statsig as the fork's own dependency (the Cursor SDK's own copy is known)",
    name: /^@statsig\/.+|^statsig-.+/,
    direct: true,
  },

  // The CLIs t3-lite starts: their own telemetry (#2, #6) and update checks (#5, #7). Set only where unset.
  ...[
    // Forge CLIs (C7), Homebrew in provider version checks (U3), Claude Code, Kiro and Copilot (C4).
    ["AZURE_CORE_COLLECT_TELEMETRY", "no", "C7"],
    ["GLAB_SEND_TELEMETRY", "0", "C7"],
    ["GH_TELEMETRY", "0", "C7"],
    ["HOMEBREW_NO_ANALYTICS", "1", "U3"],
    ["SRC_NO_TELEMETRY", "1", "C7"],
    ["DISABLE_TELEMETRY", "1", "C4"],
    ["DISABLE_ERROR_REPORTING", "1", "C4"],
    ["ORIGIN_NO_TELEMETRY", "1", "C7"],
    ["GRAPHITE_DISABLE_TELEMETRY", "1", "C7"],
    ["KIRO_DISABLE_TELEMETRY", "1", "C4"],
    ["COPILOT_TELEMETRY_DISABLED", "true", "C4"],
  ].map(([name, value, audit]) => optOut(audit!, CLI_TELEMETRY, name!, value!)),
  {
    kind: "present",
    audit: "C7",
    what: "the server applying the CLIs' telemetry switches at start",
    in: "apps/server/src/bin.ts",
    pattern: /^\s*applyCliTelemetryOptOuts\(process\.env\);/m,
  },
  {
    kind: "present",
    audit: "C4",
    what: "Codex started with analytics off",
    in: "apps/server/src/provider/codexLaunchArgs.ts",
    pattern: /"analytics\.enabled=false"/,
  },
  {
    kind: "present",
    audit: "C4",
    what: "Codex's app server started with the analytics-off arguments",
    in: "apps/server/src/provider/codexLaunchArgs.ts",
    pattern: /\.\.\.codexAnalyticsOffArgs\(/,
  },
  {
    kind: "present",
    audit: "C4",
    what: "Codex's app server launched with the arguments that turn analytics off",
    in: "apps/server/src/provider/CodexProvider.ts",
    pattern: /\breturn codexAppServerArgs\(/,
  },
  // The Cursor SDK's analytics sender, emptied in each of its builds: no event is queued or sent.
  {
    kind: "present",
    audit: "C4",
    what: "the Cursor SDK's analytics events dropped (its require and import builds)",
    in: { patchOf: "@cursor/sdk" },
    pattern: /^\+.*\bfunction Z\(t,r,e\)\{\}async function tt\(/gm,
    count: 2,
  },
  {
    kind: "present",
    audit: "C4",
    what: "the Cursor SDK's analytics events dropped (its Bun build)",
    in: { patchOf: "@cursor/sdk" },
    pattern: /^\+.*\bfunction OA\(e,t,r\)\{\}async function DA\(/m,
  },
  ...["apps/server/src/textGeneration/CodexTextGeneration.ts", "apps/server/src/cli/triage.ts"].map(
    (file): Guard => ({
      kind: "present",
      audit: "C4",
      what: "Codex's one-off runs started with the analytics-off arguments",
      in: file,
      pattern: /codexAnalyticsOffArgs\([\s\S]*\.\.\.analyticsOff,/,
    }),
  ),
  ...[
    "packages/source-control-tanstack-source/src/server/TanStackSourceCredentials.ts",
    "packages/source-control-tanstack-source/src/server/TanStackSourceSourceControlProvider.ts",
  ].map((file): Present => ({
    kind: "present",
    audit: "C7",
    what: "SRC_NO_TELEMETRY=1 on the `src auth` commands",
    in: file,
    pattern: /SRC_NO_TELEMETRY: "1"/,
  })),
  ...[
    ["GITEA_CLI_NO_UPDATE_NOTIFIER", "1"],
    ["GH_NO_UPDATE_NOTIFIER", "1"],
    ["GH_NO_EXTENSION_UPDATE_NOTIFIER", "1"],
    ["GLAB_CHECK_UPDATE", "0"],
  ].map(([name, value]) => optOut("U3", CLI_UPDATE_CHECKS, name!, value!)),
  {
    kind: "present",
    audit: "U3",
    what: "the server applying the forge CLIs' update-check switches at start",
    in: "apps/server/src/bin.ts",
    pattern: /^\s*applyCliUpdateCheckOptOuts\(process\.env\);/m,
  },
  {
    kind: "present",
    audit: "U3",
    what: "az's discovery probe reading its installed version, not `az --version`",
    in: "packages/source-control-azure-devops/src/server/AzureDevOpsSourceControlProvider.ts",
    pattern: /^\s*versionArgs: \["version", "--output", "yaml"\],/m,
  },
  ...[
    ["DISABLE_AUTOUPDATER", "1"],
    ["OPENCODE_DISABLE_AUTOUPDATE", "true"],
    ["PI_SKIP_VERSION_CHECK", "1"],
    ["KIRO_NO_AUTO_UPDATE", "1"],
  ].map(([name, value]) => optOut("U3", PROVIDER_UPDATE_CHECKS, name!, value!)),
  {
    kind: "present",
    audit: "U3",
    what: "the provider sessions' environment applying PROVIDER_UPDATE_CHECK_OPT_OUTS",
    in: PROVIDER_UPDATE_CHECKS,
    pattern: /Object\.entries\(PROVIDER_UPDATE_CHECK_OPT_OUTS\)/,
  },
  {
    kind: "absent",
    audit: "U3",
    what: "the provider update-check switches turned off anywhere but the user's own terminal",
    pattern: /\bupdateCheckOptOuts:\s*false\b/,
    except: "apps/server/src/terminal/Manager.ts",
    code: true,
  },
  {
    kind: "present",
    audit: "U3",
    what: "MUSE_NO_AUTO_UPDATE=1 on Muse sessions",
    in: "packages/provider-muse/src/server/capabilities.ts",
    pattern: /MUSE_NO_AUTO_UPDATE: "1"/,
  },
  // GEN-36: both automatic update checks start off.
  ...offByDefault("U3", "enableProviderUpdateChecks", "the agents' version checks"),
  {
    kind: "present",
    audit: "U3",
    what: "the install-state subscriptions' release lookup gated on the setting",
    in: "apps/server/src/provider/providerInstallation.ts",
    pattern:
      /\bcurrent\.enableProviderUpdateChecks\s*\?\s*Effect\.forkDetach\(route\.checkForUpdate\)\s*:\s*Effect\.void/,
  },
  {
    kind: "present",
    audit: "U3",
    what: "Antigravity's release lookup reading the setting, off when unreadable",
    in: "apps/server/src/provider/AntigravityInstallation.ts",
    pattern:
      /\bupdateChecksEnabled: settings\.getSettings\.pipe\(\s*Effect\.map\(\(value\) => value\.enableProviderUpdateChecks\),\s*Effect\.orElseSucceed\(\(\) => false\),?\s*\),/,
  },
  // GEN-37: Check agents now, the one way past the setting, runs only when the user presses it.
  {
    kind: "present",
    audit: "U3",
    what: "the agents' on-request version check off unless a request turns it on",
    in: "packages/provider-core/src/server/ProviderLatestVersions.ts",
    pattern:
      /\bexport const UpdateCheckRequested = Context\.Reference<boolean>\(\s*"[^"]+",\s*\{ defaultValue: \(\) => false \},?\s*\);/,
  },
  {
    kind: "absent",
    audit: "U3",
    what: "the agents' on-request version check turned on outside Check agents now's request",
    // Anything but reading it (`yield*`): provided, curried, aliased, layered, or defined again.
    pattern: /(?<!yield\*\s*(?:[\w$]+\.)?)\bUpdateCheckRequested\b/,
    except: exactPaths([
      "apps/server/src/ws.ts",
      "packages/provider-core/src/server/ProviderLatestVersions.ts",
    ]),
    code: true,
  },
  {
    kind: "present",
    audit: "U3",
    what: "the agents' on-request version check only defined where it is defined",
    in: "packages/provider-core/src/server/ProviderLatestVersions.ts",
    // Its name and its key, and nothing else there.
    pattern: /(?<!yield\*\s*(?:[\w$]+\.)?)\bUpdateCheckRequested\b/g,
    count: 2,
    max: 2,
  },
  {
    kind: "present",
    audit: "U3",
    what: "the agents' on-request version check turned on only for Check agents now's request",
    in: "apps/server/src/ws.ts",
    pattern:
      /\bif \(input\.checkForUpdates === true\) \{(?:(?!\n {12}\})[\s\S])*?\.pipe\(Effect\.provideService\(ProviderLatestVersions\.UpdateCheckRequested, true\)\);\s*return \{ providers: \[\] \};\s*\}/g,
    max: 1,
  },
  {
    kind: "present",
    audit: "U3",
    what: "one place turning the agents' on-request version check on",
    in: "apps/server/src/ws.ts",
    pattern: /(?<!yield\*\s*(?:[\w$]+\.)?)\bUpdateCheckRequested\b/g,
    max: 1,
  },
  {
    kind: "absent",
    audit: "U3",
    what: "Check agents now's request sent from anywhere but its button",
    // Any value, literal or not, shorthand included. The desktop's own updater (U1) shares the name.
    pattern: /\bcheckForUpdates\b/,
    except: exactPaths([
      CHECK_AGENTS_WEB,
      CHECK_AGENTS_MOBILE,
      ...CHECK_AGENTS_PLUMBING.map(([file]) => file),
      ...DESKTOP_UPDATER_CHECKS.map(([file]) => file),
    ]),
    code: true,
  },
  // No more mentions there than the updater's own, each in one of its own forms (its method, read,
  // called or typed, and its span names), so none of them can be Check agents now's request, nor
  // replace one that was renamed.
  ...DESKTOP_UPDATER_CHECKS.flatMap(([file, mentions]): Present[] => [
    {
      kind: "present",
      audit: "U3",
      what: `the desktop updater's own checkForUpdates in ${file.slice(file.lastIndexOf("/") + 1)}, and no more`,
      in: file,
      pattern: /\bcheckForUpdates\b/g,
      count: 0,
      max: mentions,
    },
    {
      kind: "present",
      audit: "U3",
      what: `the desktop updater's own checkForUpdates in ${file.slice(file.lastIndexOf("/") + 1)}, each in its own form`,
      in: file,
      pattern:
        /\.checkForUpdates\b(?!\s*(?:\|\||&&|\?\?)?=(?!=))|\bconst checkForUpdates = Effect\.fn\(|\bcheckForUpdates\??: (?:Effect\.|\()|\bcheckForUpdates\(/g,
      count: mentions,
      max: mentions,
    },
  ]),
  // The request's field, as declared, as keyed on the client and as read by the server, and nothing more.
  ...CHECK_AGENTS_PLUMBING.flatMap(([file, role, line]): Present[] => [
    {
      kind: "present",
      audit: "U3",
      what: `Check agents now's request field ${role}`,
      in: file,
      pattern: line,
      max: 1,
    },
    {
      kind: "present",
      audit: "U3",
      what: `Check agents now's request field ${role}, and named nowhere else there`,
      in: file,
      pattern: /\bcheckForUpdates\b/g,
      max: 1,
    },
  ]),
  ...(
    [
      [
        CHECK_AGENTS_WEB,
        "onClick",
        // The handler's opening, then the request, before the handler closes (`}}`) or another
        // opens; then, with no other element or handler between, that button's own label.
        /onClick=\{\(\) => \{(?:(?!=\{\(\) =>|\}\s*\})[\s\S]){0,600}?input: \{ checkForUpdates: true \}(?:(?!=\{\(\) =>|onClick=|<)[\s\S]){0,1200}?\}\}\s*>\s*\{isChecking \? gt`Checking agents…` : gt`Check agents now`\}/g,
      ],
      [
        CHECK_AGENTS_MOBILE,
        "onPress",
        // The row's label, then its own handler (no other row, handler or element between), then
        // the request, before that handler closes or another opens.
        /label=\{gt`Check agents now`\}(?:(?!label=|=\{\(\) =>|\}\s*\}|<)[\s\S]){0,600}?onPress=\{\(\) => \{(?:(?!=\{\(\) =>|\}\s*\})[\s\S]){0,600}?input: \{ checkForUpdates: true \}/g,
      ],
    ] as const
  ).flatMap(([file, handler, pattern]): Present[] => [
    {
      kind: "present",
      audit: "U3",
      what: `Check agents now's request sent from its button's ${handler}`,
      in: file,
      pattern,
      max: 1,
    },
    {
      kind: "present",
      audit: "U3",
      what: `Check agents now's request sent only from its button's ${handler}, once`,
      in: file,
      pattern: /\bcheckForUpdates\b/g,
      max: 1,
    },
  ]),
  {
    kind: "absent",
    audit: "U3",
    what: "Check agents now's button pressed by code instead of the user",
    // A click, submit or event the code makes itself would send the request with no press: the
    // names at all (called, bound or passed on, or as strings), events made, a ref to reach it,
    // and an element's own props or handlers read back to call them.
    pattern:
      /\.(?:click|requestSubmit|submit|dispatchEvent|props|onClick|onPress)\b|["'`](?:click|requestSubmit|submit|dispatchEvent|props|onClick|onPress)["'`]|\bnew\s+\w*Event\s*\(|\bref\s*[=:]|\bcloneElement\b/,
    in: exactPaths([CHECK_AGENTS_WEB, CHECK_AGENTS_MOBILE]),
    code: true,
  },
  {
    kind: "present",
    audit: "U1",
    what: "the desktop app's automatic update checks off by default (automaticUpdateChecks)",
    in: DESKTOP_SETTINGS,
    pattern: /^\s*automaticUpdateChecks: false,$/m,
    max: 1,
  },
  {
    kind: "present",
    audit: "U1",
    what: "a saved automatic update checks setting read as on only when it says true",
    in: DESKTOP_SETTINGS,
    pattern: /\bautomaticUpdateChecks: parsed\.automaticUpdateChecks === true,/,
  },
  {
    kind: "absent",
    audit: "U1",
    what: "the desktop app's automatic update checks turned on in code (automaticUpdateChecks)",
    pattern: /\bautomaticUpdateChecks\s*(:|(?:\?\?|\|\|)?=|\?\?|\|\|)\s*true\b/,
    code: true,
  },
  {
    kind: "present",
    audit: "U1",
    what: "the desktop update pollers started only where the setting is read",
    in: DESKTOP_UPDATES,
    // Its definition and its one use, in syncAutomaticChecks.
    pattern: /\bstartUpdatePollers\b/g,
    count: 2,
    max: 2,
  },
  {
    kind: "present",
    audit: "U1",
    what: "the desktop update pollers following the saved setting",
    in: DESKTOP_UPDATES,
    // Pins the pollers' one start (counted above) right after the setting's check.
    pattern:
      /\bconst enabled = \(yield\* desktopSettings\.get\)\.automaticUpdateChecks;[\s\S]*?\bif \(!enabled \|\| Option\.isNone\(parent\)\) return current;\s*const scope = yield\* Scope\.fork\(parent\.value\);\s*yield\* startUpdatePollers\.pipe\(Scope\.provide\(scope\)\);/,
  },
  {
    kind: "present",
    audit: "U1",
    what: "the startup-recovery window's update check gated on the setting",
    in: "apps/desktop/src/app/DesktopStartupRecovery.ts",
    pattern:
      /\(yield\* desktopSettings\.get\)\.automaticUpdateChecks &&\s*!\(yield\* Ref\.getAndSet\(checkedRef, true\)\)\s*\)\s*\{\s*yield\* updates\.check\("startup-recovery"\)\.pipe\(Effect\.forkScoped\);/,
  },
  {
    kind: "present",
    audit: "U1",
    what: "the startup-recovery window checking only where the setting or its button allows",
    in: "apps/desktop/src/app/DesktopStartupRecovery.ts",
    // The gated check above and the Check for a newer version button.
    pattern: /\bupdates\.check\(/g,
    count: 2,
    max: 2,
  },
  {
    kind: "present",
    audit: "U1",
    what: "the startup-recovery window's button checking only from its Ask offer",
    in: "apps/desktop/src/app/DesktopStartupRecovery.ts",
    pattern:
      /\bcase "check":\s*if \(current\._tag === "Ask" \|\| \(yield\* retryCheck\)\)\s*yield\* updates\.check\("startup-recovery"\);\s*return;/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "Firebase Messaging's delivery metrics to Firelog off on Android",
    in: "apps/mobile/modules/t3-agent-notifications/android/src/main/AndroidManifest.xml",
    pattern:
      /^\s*<meta-data android:name="delivery_metrics_exported_to_big_query_enabled" android:value="false" \/>/m,
  },

  // Other connections, removed or redirected by #5 and #7.
  {
    kind: "present",
    audit: "C2",
    what: "Clerk loaded on the web and desktop only once T3 Connect is started",
    in: "apps/web/src/cloud/publicConfig.ts",
    pattern: /hasCloudBuildConfig\(\) && \(isT3ConnectStarted\(\) \|\| isHostedStaticApp\(\)\)/,
  },
  {
    kind: "present",
    audit: "C2",
    what: "Clerk mounted on mobile only once T3 Connect is started",
    in: "apps/mobile/src/features/cloud/CloudAuthProvider.tsx",
    pattern: /if \(!publishableKey \|\| !started\)/,
  },
  {
    kind: "present",
    audit: "C2",
    what: "Clerk's native instance attached on mobile only once T3 Connect is started",
    in: "apps/mobile/src/features/cloud/CloudAuthProvider.tsx",
    pattern:
      /const attach = \(\) =>\s*cloudAccountService\.attach\(\s*getClerkInstance\([^)]*\),?\s*\);\s*if \(isT3ConnectStarted\(\)\) \{\s*attach\(\);\s*\} else \{\s*const unsubscribe = subscribeT3ConnectStarted\(/,
  },
  {
    kind: "present",
    audit: "C2",
    what: "the web app loading Clerk only with cloud public config",
    in: "apps/web/src/main.tsx",
    pattern:
      /const managedAuthShellModule =\s*clerkPublishableKey && hasCloudPublicConfig\(\)\s*\?\s*isElectron\s*\?\s*import\("\.\/components\/clerk\/ElectronManagedAuthShell"\)\s*:\s*import\("\.\/components\/clerk\/BrowserManagedAuthShell"\)\s*:\s*null;/,
  },
  {
    kind: "present",
    audit: "C2",
    what: "Clerk's native instance attached on mobile only in the gated branches",
    in: "apps/mobile/src/features/cloud/CloudAuthProvider.tsx",
    pattern: /\battach\(\)/g,
    count: 2,
    max: 2,
  },
  {
    kind: "absent",
    audit: "C2",
    what: "Clerk's managed auth shells loaded outside main.tsx's gate",
    // Any specifier naming a shell: relative, from its own folder, or through the `~/` alias.
    pattern: /["'`][^"'`]*\b(Electron|Browser)ManagedAuthShell(\.tsx?)?["'`]/,
    except: "apps/web/src/main.tsx",
    code: true,
  },
  {
    kind: "present",
    audit: "C2",
    what: "Clerk's managed auth shells named in main.tsx only by its gated imports",
    in: "apps/web/src/main.tsx",
    pattern: /["'`][^"'`]*\b(Electron|Browser)ManagedAuthShell(\.tsx?)?["'`]/g,
    count: 2,
    max: 2,
  },
  {
    kind: "absent",
    audit: "C2",
    what: "Clerk's native instance created outside the gated attach",
    pattern: /\bgetClerkInstance\(/,
    except: "apps/mobile/src/features/cloud/CloudAuthProvider.tsx",
    code: true,
  },
  {
    kind: "present",
    audit: "C2",
    what: "Clerk's native instance created once on mobile, in the gated attach",
    in: "apps/mobile/src/features/cloud/CloudAuthProvider.tsx",
    pattern: /\bgetClerkInstance\(/g,
    max: 1,
  },
  ...CLERK_MOUNTS.map((file): Present => ({
    kind: "present",
    audit: "C2",
    what: "one ClerkProvider in each gated mount",
    in: file,
    pattern: /<ClerkProvider\b/g,
    max: 1,
  })),
  {
    kind: "absent",
    audit: "C2",
    what: "a ClerkProvider outside the gated mounts",
    pattern: /<ClerkProvider\b/,
    except: new RegExp(`^(${CLERK_MOUNTS.map((file) => file.replaceAll(".", "\\.")).join("|")})$`),
  },
  {
    kind: "absent",
    audit: "U2",
    what: "a model manifest fetched from GitHub",
    pattern: /https:\/\/[^"'`\s]*model-manifest/,
  },
  {
    kind: "absent",
    audit: "U2",
    what: "a network client in the model manifest service",
    in: "apps/server/src/provider/ModelManifest.ts",
    pattern: /\bHttpClient\b|\bfetch\(/,
  },
  {
    kind: "present",
    audit: "U4",
    what: "the server's hourly update staging switched off",
    in: "apps/server/src/cloud/selfUpdate.ts",
    pattern: /^const STAGES_UPDATES_IN_BACKGROUND = false;$/m,
  },
  {
    kind: "present",
    audit: "U4",
    what: "the fork as the CLI's release repository",
    in: "packages/shared/src/cliRelease.ts",
    pattern: /^export const CLI_RELEASE_REPOSITORY = "horststaley\/v3studio";$/m,
  },
  {
    kind: "absent",
    audit: "U4",
    what: "upstream's releases, install scripts or npm package",
    pattern:
      /pingdotgg\/t3code\/releases|repos\/pingdotgg\/t3code|\b\w*(REPOSITORY|REPO|[Rr]epository|[Rr]epo)\w*(\s*:\s*[\w.<>| ]+)?\s*=\s*["'`]pingdotgg\/t3code["'`]|(\?\?|\|\|)\s*["'`]pingdotgg\/t3code["'`]|raw\.githubusercontent\.com\/pingdotgg|t3\.codes\/install|(registry\.npmjs\.org|npmjs\.com\/package)\/t3(?![\w.-])/,
  },
  {
    kind: "present",
    audit: "I1",
    what: "the fork's releases in the shell install script",
    in: "scripts/install.sh",
    pattern: /^repo="horststaley\/v3studio"$/m,
  },
  {
    kind: "present",
    audit: "I1",
    what: "the fork's releases in the PowerShell install script",
    in: "scripts/install.ps1",
    pattern: /^\$repo = "horststaley\/v3studio"$/m,
  },
  {
    kind: "present",
    audit: "I1",
    what: "the fork's releases in the npm launcher",
    in: "scripts/npm-launcher/t3.mjs",
    pattern: /"https:\/\/github\.com\/horststaley\/v3studio\/releases\/download"/,
  },
  {
    kind: "absent",
    audit: "I1",
    what: "a hint to run upstream's `t3` npm package",
    pattern:
      /\b(npx|bunx|(pnpm|yarn)( -{1,2}[\w-]+(=\S+)?)* dlx)( -{1,2}[\w-]+(=\S+)?)* t3\b|\b(npm|pnpm|bun|yarn)( -{1,2}[\w-]+(=\S+)?)* (install|i|add|global add)( -{1,2}[\w-]+([= ](\$\{[^}]*\}+\)?|[^\s$-]\S*))?)* t3\b|\b(npm exec|npm x|bun x)( -{1,2}[\w-]+(=\S+)?)* t3\b|--package[= ]t3\b|\bsuggestedPackageSpec\b|\$\{\w*[Rr]unner\w*\} t3@/,
    code: true,
  },
  {
    kind: "present",
    audit: "U6",
    what: "mobile over-the-air updates off",
    in: "apps/mobile/app.config.ts",
    pattern: /^ {2}updates: \{\n\s*enabled: false,\n\s*\},/m,
  },
  { kind: "absent", audit: "U6", what: "Expo's update service", pattern: /u\.expo\.dev/ },
  {
    kind: "absent",
    audit: "U6",
    what: "expo-updates used by the app",
    pattern: /["'`]expo-updates(\/[^"'`]*)?["'`]/,
    code: true,
  },
  {
    kind: "absent",
    audit: "O1",
    what: "app.t3.codes claimed as the mobile app's link domain",
    in: "apps/mobile/app.config.ts",
    pattern: /app\.t3\.codes|HOSTED_APP_HOST/,
    code: true,
  },
  {
    kind: "absent",
    audit: "O1",
    what: "pairing links through the hosted app",
    pattern: /\bbuildHostedPairingUrl\b|\bresolveHostedPairingUrl\b/,
  },
  {
    kind: "absent",
    audit: "O1",
    what: "a pairing link built on the hosted app's origin",
    pattern:
      /\bnew URL\(\s*["'`]\/pair\b[^)]*\b(DEFAULT_HOSTED_APP_URL|configuredHostedAppUrl|\w*[Hh]ostedApp\w*)\b|\bapp\.t3\.codes\/pair\b/,
    code: true,
  },
  {
    kind: "present",
    audit: "O1",
    what: "the hosted app's origin used in hostedPairing.ts only to recognize it and to pick its channel",
    in: "apps/web/src/hostedPairing.ts",
    pattern: /\bconfiguredHostedAppUrl\(\)/g,
    max: 3,
  },
  {
    kind: "present",
    audit: "O1",
    what: "outside MCP clients given the thread's title, not a hosted link, for ids an in-app link can't hold",
    in: "apps/server/src/mcp/McpInvocationContext.ts",
    pattern: /!copyableThreadLink\(ref, null\)/,
  },
  {
    kind: "present",
    audit: "O1",
    what: "outside MCP clients' thread links from a hosted app the server names, with no default",
    in: "apps/server/src/auth/McpOAuth.ts",
    pattern: /\byield\* configuredHostedAppUrlConfig\b/,
  },
  {
    kind: "absent",
    audit: "O1",
    what: "outside MCP clients' thread links from the hosted-app config that defaults to upstream's",
    in: "apps/server/src/auth/McpOAuth.ts",
    pattern: /\bhostedAppUrlConfig\b/,
    code: true,
  },
  {
    kind: "absent",
    audit: "O1",
    what: "thread, prompt or outside-MCP links falling back to the hosted app",
    except: "apps/web/src/hostedPairing.ts",
    pattern:
      /(\?\?|\|\|)\s*DEFAULT_HOSTED_APP_URL\b|\borigin\??(?::\s*string)?\s*=\s*DEFAULT_HOSTED_APP_URL\b|Effect\.as\(DEFAULT_HOSTED_APP_URL\)|\bhostedThreadLink\([^,()]*\)|\bconfiguredHostedAppUrl\(\)|\borigin\s*:\s*DEFAULT_HOSTED_APP_URL\b/,
    code: true,
  },
  {
    kind: "absent",
    audit: "O1",
    what: "a link built on upstream's hosted app",
    except: "packages/shared/src/threadLinks.ts",
    pattern:
      /\b\w*[Ll]ink\w*\([^)]*\bDEFAULT_HOSTED_APP_URL\b|\bnew URL\(.*,\s*DEFAULT_HOSTED_APP_URL\b|\$\{DEFAULT_HOSTED_APP_URL\}/,
    code: true,
  },
  ...keptTo("O1", "upstream's hosted app", /\bDEFAULT_HOSTED_APP_URL\b/, HOSTED_APP_URL_USES),
  ...keptTo(
    "O1",
    "a URL of upstream's hosted app",
    /https?:\/\/([\w-]+\.)?app\.t3\.codes\b|\bapp\.t3\.codes\//,
    HOSTED_APP_LITERAL_USES,
  ),
  {
    kind: "absent",
    audit: "O1",
    // An editor fetches the schema a t3.json names; the fork's copy is packages/shared/schema/t3.schema.json.
    what: "upstream's hosted t3.json schema",
    in: /^(?!\.repos\/)/,
    except: AUDIT_PATH,
    pattern: /t3\.codes\/schema/,
  },
  {
    kind: "absent",
    audit: "O3",
    what: "upstream's triage playbook or issue filing",
    in: /^(\.github\/triage\/|apps\/server\/src\/triage\/|apps\/server\/src\/cli\/triage\.ts$)/,
    except: /\.test\.ts$/,
    pattern: /pingdotgg|raw\.githubusercontent\.com|gh issue create/,
  },
  {
    kind: "present",
    audit: "O4",
    what: "every Electron session's spellchecker set up by the bundled dictionaries, off macOS, before the app is ready",
    in: "apps/desktop/src/app/DesktopApp.ts",
    pattern:
      /if \(environment\.platform !== "darwin"\) \{\s*const configureSpellcheck = yield\* DesktopSpellcheck\.prepare\(userDataPath\);\s*yield\* electronApp\.on\("session-created", configureSpellcheck\);\s*\}[\s\S]*?yield\* electronApp\.whenReady\b/,
  },
  {
    kind: "present",
    audit: "O4",
    what: "a session's dictionary download pointed at a file URL before anything else in it",
    in: SPELLCHECK,
    pattern:
      /const downloadUrl = `\$\{NodeURL\.pathToFileURL\(bundleDir\)\.href\}\/`;\s*return \(session: Electron\.Session\) => \{\s*session\.setSpellCheckerDictionaryDownloadURL\(downloadUrl\);/,
  },
  {
    kind: "present",
    audit: "O4",
    what: "one dictionary download URL in the session setup",
    in: SPELLCHECK,
    pattern: /\bsetSpellCheckerDictionaryDownloadURL\b/g,
    max: 1,
  },
  {
    kind: "absent",
    audit: "O4",
    what: "a spellchecker dictionary download URL set anywhere else",
    except: SPELLCHECK,
    pattern: /setSpellCheckerDictionaryDownloadURL/,
  },
  {
    kind: "absent",
    audit: "O4",
    what: "the spellchecker turned on, or its languages set, outside the session setup above",
    in: /^apps\/desktop\/src\//,
    except: /^apps\/desktop\/src\/app\/DesktopSpellcheck\.ts$|\.test\.ts$/,
    pattern: /\bsetSpellChecker(Enabled|Languages)\s*\(/,
    code: true,
  },
  {
    kind: "absent",
    audit: "O4",
    what: "a new Electron session, whose spellchecker is on by default",
    pattern:
      /\b(fromPartition|fromPath)\(|\bpartition:\s*(?!null\b|string\b|Schema\.)\S|\bpartition:\s*$|(?:^|[{,])\s*partition\s*(?:[,}]|$)/,
    in: /^apps\/desktop\/src\//,
    // The preview browser's session, whose dictionaries session-created keeps local, and the IPC method that hands its
    // partition to the renderer; a diagnostics field; and tests.
    except:
      /^apps\/desktop\/src\/(preview\/BrowserSession|ipc\/methods\/preview|electron\/ElectronWindow)\.ts$|\.test\.ts$/,
    code: true,
  },
  {
    kind: "absent",
    audit: "O4",
    what: "a new Electron session through a partition option where the preview browser's session is made or handed on",
    in: /^apps\/desktop\/src\/(preview\/BrowserSession|ipc\/methods\/preview|electron\/ElectronWindow)\.ts$/,
    // Allowed: schema fields, the preview partition handed to the renderer, and the diagnostics copy.
    pattern:
      /\bpartition:\s*(?!null\b|string\b|Schema\.|yield\* manager\.getBrowserPartition\(|webPreferences\?\.partition \?\? null\b)\S|\bpartition:\s*$|\bwebPreferences:\s*\{[^}]*\bpartition\b/,
    code: true,
  },
  ...Object.entries(PREVIEW_WEB_PREFERENCES_USES).map(([path, max]): Guard => ({
    kind: "present",
    audit: "O4",
    what: `webPreferences named in ${path} only where it already was`,
    in: path,
    pattern: /\bwebPreferences\b/g,
    count: 0,
    max,
  })),
  {
    kind: "present",
    audit: "O4",
    what: "one Electron session in the preview browser, its dictionaries kept local by session-created",
    in: "apps/desktop/src/preview/BrowserSession.ts",
    pattern: /\b(fromPartition|fromPath)\(/g,
    max: 1,
  },
  {
    kind: "absent",
    audit: "O4",
    what: "a new Electron session where the preview browser's partition is handed on",
    in: /^apps\/desktop\/src\/(ipc\/methods\/preview|electron\/ElectronWindow)\.ts$/,
    // A shorthand `partition` too: a webPreferences object the line-by-line checks see only one line of.
    pattern: /\b(fromPartition|fromPath)\(|(?:^|[{,])\s*partition\s*(?:[,}]|$)/,
    code: true,
  },
  {
    kind: "present",
    audit: "O2",
    what: "a forge video the server can't fetch held behind the remote image gate",
    in: PULL_REQUEST_MARKDOWN,
    pattern: /\breturn assetUrl\._tag === "Failure" \? \(\s*<RemoteImageGate src=\{fetchUrl\}/,
  },
  {
    kind: "present",
    audit: "O2",
    what: "a video from a site no forge claims held behind the remote image gate",
    in: PULL_REQUEST_MARKDOWN,
    pattern:
      /<RemoteImageGate\b[^>]*\bsrc=\{segment\.url\}[^>]*>\s*<MediaVideoPlayer\s+src=\{segment\.url\}/,
  },
  {
    kind: "present",
    audit: "O2",
    what: "no video player in PR and issue bodies beyond the two the guards above hold",
    in: PULL_REQUEST_MARKDOWN,
    pattern: /<MediaVideoPlayer\b/g,
    count: 2,
    max: 2,
  },
  {
    kind: "absent",
    audit: "O5",
    what: "a third-party favicon service",
    pattern:
      /google\.com\/s2\/favicons|gstatic\.com\/favicon|faviconUrlForOrigin|icons\.duckduckgo\.com|icon\.horse|favicone\.com/,
  },
  {
    kind: "absent",
    audit: "O6",
    what: "the GitHub star check",
    pattern:
      /sourceControl\.\w*[Ss]tar(red)?\b|GitHubStarPrompt|\/user\/starred|\baddStar\b|\bstarRepository\b|\bviewerHasStarred\b/,
  },
  {
    kind: "present",
    audit: "O9",
    what: "Office previews' fonts loaded from the app, not cdn.jsdelivr.net",
    in: "apps/web/src/components/files/office/fonts.ts",
    pattern: /^configureFontCdn\(\{ baseUrl: false \}\);$/m,
  },
  {
    kind: "present",
    audit: "O9",
    what: "Office previews' font CDN configured once, by the switch above",
    in: "apps/web/src/components/files/office/fonts.ts",
    pattern: /\bconfigureFontCdn\s*\(/g,
    count: 1,
    max: 1,
  },
  {
    kind: "absent",
    audit: "O9",
    what: "an Office font load that skips fonts.ts and its CDN switch",
    pattern: /\b(loadBundledFontBytes|configureFontCdn)\b/,
    except: "apps/web/src/components/files/office/fonts.ts",
    code: true,
  },
  {
    kind: "absent",
    audit: "O9",
    what: "the font package's CDN or remote-font loaders (jsDelivr, Bunny Fonts, Google Fonts)",
    pattern:
      /["'`]@betteroffice\/fonts\/(cdn|remote)["'`]|\b(createFontProvider|loadRemoteFontFaces|fetchRemoteFont(Rules|Slices))\b/,
    code: true,
  },
  {
    kind: "absent",
    audit: "O10",
    what: "react-grab's core (react-grab.com version check, Google Fonts); import react-grab/primitives",
    pattern: /["'`]react-grab(\/(?!primitives["'`])[^"'`]*)?["'`]/,
    code: true,
  },

  // Defaults GEN-13 set (#10, #12): what third parties see waits for the user.
  ...offByDefault("O2", "remoteImagesAutoLoad", "remote images loading without asking"),
  // The client's hold O2's and C9's location setting; the server's, O7's and C9's download setting.
  ...(
    [
      ["DEFAULT_CLIENT_SETTINGS", "ClientSettingsSchema", "O2"],
      ["DEFAULT_SERVER_SETTINGS", "ServerSettings", "O7"],
    ] as const
  ).map(([name, schema, audit]): Guard => ({
    kind: "present",
    audit,
    what: `${name} decoded from ${schema} alone, so it keeps its defaults`,
    in: CONTRACTS,
    pattern: new RegExp(
      `\\b${name}(?::\\s*\\w+)?\\s*=\\s*Schema\\.decodeSync\\(${schema}\\)\\(\\{\\}\\);`,
    ),
  })),
  {
    kind: "present",
    audit: "O2",
    what: "no site's images allowed by default (remoteImageAllowedHosts)",
    in: CONTRACTS,
    pattern:
      /\bremoteImageAllowedHosts: Schema\.Array\(Schema\.String\)\.pipe\(\s*Schema\.withDecodingDefault\(Effect\.succeed\(\[\]\)\),?\s*\),/,
  },
  {
    kind: "present",
    audit: "O2",
    what: "a remote image loading without asking only when the setting is on or its host allowed",
    in: /^packages\/shared\/src\//,
    pattern:
      /\bif \(settings\.remoteImagesAutoLoad\) return true;\s*const host = remoteImageHost\(src\);\s*return host === null \|\| settings\.remoteImageAllowedHosts\.includes\(host\);/,
  },
  {
    kind: "present",
    audit: "O2",
    what: "the mobile app's remote images held back unless the user turned the setting on",
    in: /^apps\/mobile\/src\//,
    pattern: /\bconst remoteImagesAutoLoad = storedPreferences\?\.remoteImagesAutoLoad === true;/,
  },
  {
    kind: "present",
    audit: "O2",
    what: "the web gate showing a remote image only when the decision allows it or the user loaded it",
    in: /^apps\/web\/src\//,
    pattern:
      /\bconst allowed = useClientSettings\(\(settings\) => remoteImageAllowed\(props\.src, settings\)\);[\s\S]*?\bif \(host === null \|\| allowed \|\| loadedRemoteImages\.has\(props\.src\)\) return props\.children;/,
  },
  {
    kind: "present",
    audit: "O2",
    what: "the web gate's check for views outside it asking the same decision",
    in: /^apps\/web\/src\//,
    pattern:
      /\breturn remoteImageAllowed\(src, getClientSettings\(\)\) \|\| loadedRemoteImages\.has\(src\);/,
  },
  {
    kind: "present",
    audit: "O2",
    what: "the mobile gate asking the decision with the user's settings",
    in: /^apps\/mobile\/src\//,
    pattern:
      /\bconst settings = \{ remoteImagesAutoLoad, remoteImageAllowedHosts \};\s*return \(href: string\) => loaded\.has\(href\) \|\| remoteImageAllowed\(href, settings\);/,
  },
  {
    kind: "present",
    audit: "O2",
    what: "no site's images allowed by default on mobile",
    in: /^apps\/mobile\/src\//,
    pattern: /\bstoredPreferences\?\.remoteImageAllowedHosts \?\? NO_HOSTS;/,
  },
  {
    kind: "present",
    audit: "O2",
    what: "the mobile app's fallback list of allowed hosts empty",
    in: /^apps\/mobile\/src\//,
    pattern: /\bNO_HOSTS: ReadonlyArray<string> = \[\];/,
  },
  {
    kind: "present",
    audit: "O2",
    what: "the web and desktop Markdown views, gallery and tool icons asking the remote image gate",
    in: /^apps\/web\/src\//,
    pattern: WEB_IMAGE_GATE_USES,
    count: WEB_IMAGE_GATE_USE_COUNT,
  },
  {
    kind: "present",
    audit: "O2",
    what: "the mobile Markdown views, PR views, viewer, composer and tool icons asking the remote image gate",
    in: /^apps\/mobile\/src\//,
    pattern: MOBILE_IMAGE_GATE_USES,
    count: MOBILE_IMAGE_GATE_USE_COUNT,
  },
  ...(
    [
      [
        "a remote favicon or provider logo shown on web only when the setting is on",
        /^apps\/web\/src\//,
        /\bconst remoteImagesAutoLoad = useClientSettings\(\(settings\) => settings\.remoteImagesAutoLoad\);[\s\S]*?\bsrc !== null && \(remoteImagesAutoLoad \|\| remoteImageHost\(src\) === null\);/,
      ],
      [
        "a remote favicon or provider logo shown on mobile only when the setting is on",
        /^apps\/mobile\/src\//,
        /!!source && \(remoteImagesAutoLoad \|\| remoteImageHost\(source\) === null\);/,
      ],
      [
        "a PR's remote media the server can't fetch held back unless the gate allows it",
        /^apps\/mobile\/src\//,
        /\bheldBack: !proxied && !mayLoad\(url\),/,
      ],
      [
        "a Markdown video on mobile left as text unless the gate allows every source",
        /^apps\/mobile\/src\//,
        /&& mayLoad\(src\) && mayLoad\(decoded\);\s*\}\);\s*if \(sources\.length > 0 && allowed\) continue;/,
      ],
      [
        "the mobile viewer's gallery showing an image only when the gate allows it",
        /^apps\/mobile\/src\//,
        /\breturn mayLoad\(uri\) \|\| \(remoteImageHost\(href\) !== null && mayLoad\(href\)\);/,
      ],
      [
        "a mobile chat image resolved only when the gate allows it, else held back",
        /^apps\/mobile\/src\//,
        /\bif \(mayLoad\(image\.href\)\) return resolveImageSource\?\.\(image\) \?\? null;[\s\S]*?\breturn Promise\.reject\(new Error\("Image held back until the user loads it"\)\);/,
      ],
      [
        "a mobile chat image block drawn only when the server fetches it or the gate allows it",
        /^apps\/mobile\/src\//,
        /\bif \(!renderImage \|\| !\(serverFetchesImage\?\.\(block\.url\) \|\| mayLoad\(block\.url\)\)\) \{\s*return undefined;/,
      ],
      [
        "a mobile chat video block held back unless the gate allows it",
        /^apps\/mobile\/src\//,
        /\(block: MarkdownVideoBlock\) =>\s*mayLoad\(block\.url\) \? undefined : heldBackVideo\(block\.url\),/,
      ],
      [
        "a provider's remote logo in the mobile composer only when the gate allows it",
        /^apps\/mobile\/src\//,
        /\bif \(isRasterIconUrl\(model\.iconUrl\) && mayLoad\(model\.iconUrl\)\) \{/,
      ],
      [
        "the mobile viewer opening a remote URL the server can't fetch only when the gate allows it",
        /^apps\/mobile\/src\//,
        /\bconst loaded = mayLoad\(item\.resource\.url\) \|\| \(!!item\.directUrl && mayLoad\(item\.directUrl\)\);\s*if \(loaded\) return item\.resource\.url;/,
      ],
      [
        "the mobile viewer keeping the gate's answer from when it opened",
        /^apps\/mobile\/src\//,
        /\bconst \[mayLoad\] = useState\(\(\) => currentMayLoad\);/,
      ],
      [
        "a PR's swipable gallery on mobile showing only what the gate allows",
        /^apps\/mobile\/src\//,
        /\bgallery\.filter\(\(item\) => !\("uri" in item\) \|\| mayLoad\(item\.uri\)\);/,
      ],
      [
        "a chat message's gallery on mobile leaving out what the gate holds back",
        /^apps\/mobile\/src\//,
        /\bif \("uri" in preview\.source && !galleryImageMayLoad\(mayLoad, href, preview\.source\.uri\)\) \{\s*continue;/,
      ],
      [
        "a PR body's gallery on mobile showing only what the gate allows",
        /^apps\/mobile\/src\//,
        /\breturn !\("uri" in item\) \|\| galleryImageMayLoad\(mayLoad, href, item\.uri\) \? \[item\] : \[\];/,
      ],
      // Each pins the condition and the source it hands the gate; the gate counts hold the gate itself, so a
      // wrapper component around it may take its place here.
      [
        "web Markdown audio from another site behind the remote image gate",
        /^apps\/web\/src\//,
        /\breturn imageSource\._tag === "Direct" \? \(\s*<\w+ src=\{imageSource\.uri\}/,
      ],
      [
        "web Markdown images and videos from another site behind the remote image gate",
        /^apps\/web\/src\//,
        /\bif \(imageSource\._tag === "Direct"\) \{\s*const mediaSrc = resolveProtocolRelativeMediaUrl\(imageSource\.uri\);[\s\S]*?\breturn \(\s*<\w+ src=\{mediaSrc\}/,
      ],
      [
        "web Markdown media falling back to the forge's site behind the remote image gate",
        /^apps\/web\/src\//,
        /\breturn fallbackSrc === undefined \? \(\s*media\s*\) : \(\s*<\w+ src=\{fallbackSrc\}/,
      ],
      [
        "the web gallery opening a linked remote image only when the gate allows it",
        /^apps\/web\/src\//,
        /\blinkedTarget !== null && remoteImageMayLoad\(linkedTarget\) \? linkedTarget : null;/,
      ],
      [
        "a PR's forge media on web loaded from the server's copy, the forge's own URL only after it failed",
        /^apps\/web\/src\//,
        /\bconst src =\s*assetUrl\._tag === "Success" \? assetUrl\.url : assetUrl\._tag === "Failure" \? fetchUrl : null;/,
      ],
      [
        "a PR's forge media on web not fetched to learn its kind unless the server has its copy",
        /^apps\/web\/src\//,
        /\bpullRequestMediaKind\(\s*image === undefined \|\| kind !== null \|\| assetUrl\._tag !== "Success" \? null : src,\s*\),/,
      ],
      [
        "a PR's forge video on web playing the source chosen above",
        /^apps\/web\/src\//,
        /<MediaVideoPlayer\s+src=\{src === null \? null : src \+ markdownImageSourceFragment\(url\)\}/,
      ],
      [
        "web Markdown media loaded from the server's copy, the forge's own URL only after it failed",
        /^apps\/web\/src\//,
        /\bconst fallbackSrc = assetUrl\._tag === "Failure" \? props\.fallbackSrc : undefined;[\s\S]*?\bconst src =\s*assetUrl\._tag === "Success"\s*\? assetUrl\.url \+ \(props\.srcFragment \?\? ""\)\s*: fallbackSrc === undefined\s*\? null\s*: fallbackSrc \+ \(props\.srcFragment \?\? ""\);/,
      ],
      [
        "web Markdown media handing its image and video the source chosen above",
        /^apps\/web\/src\//,
        /<ChatMarkdownVideo\s+src=\{src\}\s+sourceFailed=\{unavailable\}[\s\S]*?<ChatMarkdownImage\s+key=\{[^}]*\}\s+src=\{src\}\s+sourceFailed=\{unavailable\}/,
      ],
      [
        "the web viewer's player given the source chosen above",
        /^apps\/web\/src\//,
        /<MediaVideoPlayer\s+src=\{src\}\s+label=\{item\.name\}\s+sourceFailed=\{assetUrl\._tag === "Failure"\}/,
      ],
      [
        "the web viewer playing a server asset's video only from the server's copy",
        /^apps\/web\/src\//,
        /\bconst src = asset\s*\? assetUrl\._tag === "Success"\s*\? assetUrl\.url \+ \(item\.srcFragment \?\? ""\)\s*: null\s*: item\.src;/,
      ],
      [
        "a PR's forge media on mobile loaded from the server's copy when the server fetches it",
        /^apps\/mobile\/src\//,
        /\breturn {\s*uri: asset\._tag === "Success" \? asset\.url : null,\s*proxied: true,\s*unavailable: asset\._tag === "Failure",\s*};/,
      ],
      [
        "a PR's forge video on mobile playing the server's copy when the server fetches it",
        /^apps\/mobile\/src\//,
        /\bsource: proxied \? source : { uri: url },\s*resolvePlaybackUri: resource && proxied \? async \(\) => \(await refresh\(\)\) \?\? null : undefined,/,
      ],
      [
        "a server asset's video on mobile playing only from the server's copy",
        /^apps\/mobile\/src\//,
        /\bif \("uri" in source\) return source\.uri;\s*return assetUrl === null \? null : assetUrl \+ \(source\.srcFragment \?\? ""\);/,
      ],
      [
        "the mobile viewer showing a server asset from the server's copy",
        /^apps\/mobile\/src\//,
        /\bconst url = await refreshAssetUrl\(item\.environmentId, item\.resource, signal\)[\s\S]*?\}\);\s*return { uri: url \+ \(item\.srcFragment \?\? ""\) };/,
      ],
    ] as const
  ).map(([what, where, pattern]): Guard => ({
    kind: "present",
    audit: "O2",
    what,
    in: where,
    pattern,
  })),
  ...(
    [
      [
        "web tool icons, a site's favicon and a provider's logo, each asking whether it loads",
        /^apps\/web\/src\//,
        /\breturn loads\(src\) \?/g,
        2,
      ],
      [
        "mobile tool icons, a site's favicon and a provider's logo, each asking whether it loads",
        /^apps\/mobile\/src\//,
        /\breturn loads\(source\) \?/g,
        2,
      ],
      [
        "a PR's held-back media on mobile showing the remote images bar in each of its views",
        /^apps\/mobile\/src\//,
        /\bif \(media\.heldBack\) \{\s*return <RemoteImagesBar\b/g,
        3,
      ],
      [
        "a PR's held-back media on mobile not fetched to learn its kind",
        /^apps\/mobile\/src\//,
        /\bkind === null && !media\.heldBack \? media\.uri : null\),/g,
        1,
      ],
    ] as const
  ).map(([what, where, pattern, count]): Guard => ({
    kind: "present",
    audit: "O2",
    what,
    in: where,
    pattern,
    count,
  })),
  {
    kind: "present",
    audit: "O2",
    what: "the mobile composer, chat links, viewer, chat gallery and chat Markdown handing on the gate's own answer",
    in: /^apps\/mobile\/src\//,
    pattern: MOBILE_IMAGE_GATE_HANDOFFS,
    count: MOBILE_IMAGE_GATE_HANDOFF_COUNT,
  },
  ...(
    [
      [
        "the web gate loading an image only from its Load button",
        /^apps\/web\/src\//,
        /\bloadedRemoteImages\.add\(/g,
        /\bconst load = \(event: MouseEvent\) => \{\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*loadedRemoteImages\.add\(props\.src\);/g,
        1,
      ],
      [
        "the web gate allowing a site only from its Always load button",
        /^apps\/web\/src\//,
        /\bremoteImageAllowedHosts: \[\.\.\./g,
        /\bconst alwaysLoad = \(event: MouseEvent\) => \{\s*const allowedHosts = getClientSettings\(\)\.remoteImageAllowedHosts;\s*if \(!allowedHosts\.includes\(host\)\) \{\s*void updateClientSettings\(\{ remoteImageAllowedHosts: \[\.\.\./g,
        1,
      ],
      [
        "the mobile gate loading images only from its buttons or a tap on a held-back image",
        /^apps\/mobile\/src\//,
        /(?<!function )\bloadRemoteImages\(/g,
        /\bonPress=\{\(\) => loadRemoteImages\(props\.hrefs\)\}|\bonPress=\{\(\) => \{\s*allowRemoteImageHosts\(hosts\);\s*loadRemoteImages\(props\.hrefs\);|\(\{ url \}\) => \{\s*if \(!mayLoad\(url\)\) loadRemoteImages\(\[url\]\);/g,
        3,
      ],
      [
        "the mobile gate allowing a site only from its Always load button",
        /^apps\/mobile\/src\//,
        /(?<!const )\ballowRemoteImageHosts\(/g,
        /\bonPress=\{\(\) => \{\s*allowRemoteImageHosts\(hosts\);/g,
        1,
      ],
    ] as const
  ).flatMap(([what, where, write, handler, count]): ReadonlyArray<Guard> => [
    {
      kind: "present",
      audit: "O2",
      what: `${what} (no other caller)`,
      in: where,
      pattern: write,
      count,
      max: count,
    },
    { kind: "present", audit: "O2", what, in: where, pattern: handler, count },
  ]),
  {
    kind: "absent",
    audit: "O2",
    what: "a site's images allowed in code, not by the user",
    // Writing a host list literally, as a property or a (typed) variable: one that starts with a host, names one in
    // quotes, or opens on a line of its own. The user's own additions spread the list they had and add a variable,
    // on one line.
    pattern:
      /\bremoteImageAllowedHosts\s*(?::[^=\n]*)?(?:\?\?|\|\||&&)?[:=]\s*\[(?:\s*$|\s*(?!\.\.\.|\])\S|[^\]]*["'`])/,
    code: true,
  },
  {
    kind: "present",
    audit: "O2",
    what: "the web gate's consent handlers, called only by its two buttons",
    in: /^apps\/web\/src\//,
    // From the handlers' definitions to the markup nothing runs, so neither is called on its own.
    pattern:
      /\bconst load = \(event: MouseEvent\) => \{[^}]*\};\s*const alwaysLoad = \(event: MouseEvent\) => \{[\s\S]*?\bload\(event\);\s*\};\s*return \([\s\S]*?onClick=\{load\}[\s\S]*?onClick=\{alwaysLoad\}/,
  },
  {
    kind: "present",
    audit: "O2",
    what: "<source> dropped from chat Markdown, where it would load outside the remote image gate",
    in: /^packages\/shared\/src\//,
    pattern:
      /\btagNames: \(defaultSchema\.tagNames \?\? \[\]\)\.filter\(\(tagName\) => tagName !== "source"\),/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "agent HTML pages' local-content policy (inline content and the server's own files)",
    in: /^packages\/shared\/src\//,
    pattern:
      /\bHTML_LOCAL_CONTENT_POLICY =\s*"default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; form-action 'self'";/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "the server's HTML policy built from the sandbox and the local-content policy",
    in: /^apps\/server\/src\//,
    pattern:
      /\bHTML_CONTENT_SECURITY_POLICY = `\$\{HTML_SANDBOX_POLICY\}; \$\{HTML_LOCAL_CONTENT_POLICY\}`;/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "HTML pages served under the local-content policy unless the viewer asked for remote content",
    in: /^apps\/server\/src\//,
    pattern:
      /"Content-Security-Policy": options\?\.remoteContent\s*\?\s*HTML_SANDBOX_POLICY\s*:\s*HTML_CONTENT_SECURITY_POLICY,/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "remote content served only for a key the server signed for the page",
    in: /^apps\/server\/src\//,
    pattern:
      /\bonNone: \(\) => Effect\.succeed\(false\),\s*onSome: \(key\) => verifyHtmlRemoteContentKey\(token, key\)/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "a remote-content key checked against the server's signature for the page, refused on error",
    in: /^apps\/server\/src\//,
    pattern:
      /\breturn yield\* signer\s*\.verify\(`\$\{HTML_REMOTE_CONTENT_KEY_PREFIX\}\$\{token\}`, key\)\s*\.pipe\(Effect\.orElseSucceed\(\(\) => false\)\);/,
  },
  {
    kind: "present",
    audit: "O7",
    // MCP apps carry their own policy (O8).
    what: "served HTML getting remote content only when asked for, or as an MCP app",
    in: /^apps\/server\/src\//,
    pattern:
      /\bremoteContent: asset\.remoteContent === true \|\| asset\.renderIntent === "mcp-app",/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "a guest page's remote content served only to the guest page's own request",
    in: /^apps\/server\/src\//,
    pattern:
      /\.get\(HTML_REMOTE_CONTENT_PARAM\) ===\s*"1" && request\.headers\["sec-fetch-site"\] === "same-origin",\s*\);/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "draft HTML attachments previewed under the local-content policy",
    in: /^apps\/web\/src\//,
    pattern: /\bwithHtmlLocalContentPolicy\(/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "the app showing an agent page's image only if the page itself could load it",
    in: /^packages\/shared\/src\//,
    pattern:
      /\breturn page\.searchParams\.has\(HTML_REMOTE_CONTENT_PARAM\) \|\| new URL\(src\)\.origin === page\.origin;/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "the app dropping an agent page's image the page itself couldn't load",
    in: /^packages\/shared\/src\//,
    pattern:
      /\bif \(pageSrc !== undefined && !htmlRenderPageMayLoad\(pageSrc, src\)\) return undefined;/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "the draft HTML policy tag built from the local-content policy",
    in: /^packages\/shared\/src\//,
    pattern:
      /\bconst policy = `<meta http-equiv="Content-Security-Policy" content="\$\{HTML_LOCAL_CONTENT_POLICY\}">`;/,
  },
  ...offByDefault(
    "O7",
    "allowAgentHtmlRemoteContent",
    "the server's HTML render loading remote content",
  ),
  {
    kind: "present",
    audit: "O7",
    what: "the server's HTML render reading its remote-content setting, off when unreadable",
    in: /^apps\/server\/src\//,
    pattern:
      /\bsettings\.allowAgentHtmlRemoteContent\),\s*Effect\.orElseSucceed\(\(\) => false\),\s*\);/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "the headless render's proxy allowing remote hosts only with the setting",
    in: /^apps\/server\/src\//,
    pattern: /\bmakePublicProxy\(\{ allowRemote: input\.remoteContent \}\)/,
  },
  ...(
    [
      [
        "both HTML renders passing the setting's answer on to the headless browser",
        /\bremoteContent: allowRemote,/g,
        2,
      ],
      [
        "the headless browser passing the render's answer on to its page and its proxy",
        /\bremoteContent: input\.remoteContent,/g,
        2,
      ],
    ] as const
  ).map(([what, pattern, count]): Guard => ({
    kind: "present",
    audit: "O7",
    what,
    in: /^apps\/server\/src\//,
    pattern,
    count,
  })),
  {
    kind: "present",
    audit: "O7",
    what: "the web and mobile apps reading an agent page's image request with the page's URL",
    in: /^apps\/(?:web|mobile)\/src\//,
    pattern: /\breadHtmlRenderImageRequest\((?:event\.data, src|message, pageSrc)\)/g,
    count: 2,
  },
  {
    kind: "present",
    audit: "O7",
    what: "no other code reading an agent page's image request, which could leave out the page's URL",
    in: /^(?:apps|packages)\//,
    pattern: /(?<!function )\breadHtmlRenderImageRequest\(/g,
    count: 2,
    max: 2,
  },
  {
    kind: "present",
    audit: "O7",
    what: "both of the server's HTML renders (measure and screenshot) taking the setting",
    in: /^apps\/server\/src\//,
    pattern: /\bconst allowRemote = yield\* remoteContent;/g,
    count: 2,
  },
  {
    kind: "present",
    audit: "O7",
    what: "the headless render's proxy refusing every remote host without the setting",
    in: /^apps\/server\/src\//,
    pattern:
      /\bif \(!options\.allowRemote\) \{\s*refusedHosts\.add\(request\.host\);\s*return refuse\(client, 2\);/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "a signed HTML asset served with remote content only for the key in its own request",
    in: /^apps\/server\/src\//,
    pattern:
      /\bremoteContent: yield\* Option\.match\(\s*Option\.fromNullishOr\(url\.value\.searchParams\.get\(HTML_REMOTE_CONTENT_PARAM\)\),\s*\{\s*onNone: \(\) => Effect\.succeed\(false\),\s*onSome: \(key\) => verifyHtmlRemoteContentKey\(token, key\),\s*\},?\s*\),\s*\}/,
  },
  {
    kind: "present",
    audit: "O7",
    what: "a guest render served with remote content only as its own request asks",
    in: /^apps\/server\/src\//,
    pattern:
      /\bconst remoteContent = yield\* remoteContentParam;[\s\S]*?\bfileName: htmlRenderFileName\(title\),\s*remoteContent,\s*\}\)/,
  },
  {
    kind: "absent",
    audit: "O7",
    what: "agent HTML's remote content turned on in code",
    // The always-open proxy publicProxy.ts exports for its tests may stay, but nothing may render through it.
    // A proxy given `allows` is a dispatcher's browser's (C9), which asks the owner's settings for each host.
    pattern:
      /\bremoteContent\s*(?:[:=]|(?:\?\?|\|\|)=)\s*true\b|(?<!export const publicProxy = makePublicProxy\(\{ )\ballowRemote\s*(?:[:=]|(?:\?\?|\|\|)=)\s*true\b(?!, allows \}\))|\byield\* publicProxy\b/,
    code: true,
  },
  {
    kind: "present",
    audit: "C9",
    what: "a dispatcher's browser asking the owner's settings for each host",
    in: /^apps\/server\/src\//,
    pattern:
      /\bconst proxy = await options\.startProxy\(async \(host\) =>\s*mayLoadFrom\(await options\.sites\(\), options\.studio, host\),?\s*\);/,
  },
  ...offByDefault("C9", "allowHeadlessBrowserDownload", "the headless browser downloading unasked"),
  {
    kind: "present",
    audit: "C9",
    what: "the preview browser's download gated on its setting, off when unreadable",
    in: /^apps\/server\/src\//,
    pattern:
      /\ballowDownload: serverSettings\.getSettings\.pipe\(\s*Effect\.map\(\(settings\) => settings\.allowHeadlessBrowserDownload\),\s*Effect\.orElseSucceed\(\(\) => false\),?\s*\),/,
  },
  {
    kind: "present",
    audit: "C9",
    // Left out, allowDownload defaults to downloading.
    what: "one preview browser made, the one given the download setting",
    in: /^apps\/server\/src\//,
    // Any call, with an object literal or an options value.
    pattern: /\bmakePreviewBrowser\(/g,
    max: 1,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the preview browser's download gate reading the setting it's given",
    in: /^apps\/server\/src\//,
    pattern: /\bconst allowDownload = options\.allowDownload \?\? Effect\.succeed\((true|false)\);/,
  },
  {
    kind: "present",
    audit: "C9",
    what: "a render or server preview downloading the headless browser only when allowed",
    in: /^apps\/server\/src\//,
    pattern: /\byield\* join\(release, yield\* allowDownload\)/,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the headless browser left uninstalled when its download isn't allowed",
    in: /^apps\/server\/src\//,
    pattern: /\bif \(!start\) return \{ _tag: "absent" \} as const;/,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the headless browser's unasked-for install reached only from the user's request",
    in: /^apps\/server\/src\//,
    // `install` downloads without asking the setting; its one caller is the RPC the user's Install button sends.
    pattern: /\bpreviewBrowser\.install\b/g,
    count: 1,
    max: 1,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the headless browser's unasked-for install answering the user's Install request",
    in: /^apps\/server\/src\//,
    pattern:
      /\[WS_METHODS\.previewInstallBrowser\]: \(_input\) =>\s*previewBrowser\.install\.pipe\(/,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the Install request sent only by the clients' download hooks",
    in: /^apps\/(?:web|mobile)\/src\//,
    // Web's and mobile's `useInstallHeadlessBrowser` run the RPC; mobile's permission check reads it too.
    pattern: /\bpreviewEnvironment\.installBrowser\b(?!\.permissionAtom)/g,
    count: 2,
    max: 2,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the download hooks sending the Install request only from their install function",
    in: /^apps\/(?:web|mobile)\/src\//,
    // Each hook's whole body, so an effect added to the hook that installs on mount fails.
    pattern:
      /\bexport function useInstallHeadlessBrowser\((?:environmentId: EnvironmentId)?\) {\s*const run = useAtomCommand\(previewEnvironment\.installBrowser, { reportFailure: false }\);\s*const \[download, setDownload\] = useState<HeadlessBrowserDownload \| null>\(null\);\s*const install = \((?:environmentId: EnvironmentId)?\): Promise<void> => {\s*const next = async \(\) => {\s*const result = await run\({ environmentId, input: {} }\);\s*if \(result\._tag === "Failure"\) throw squashAtomCommandFailure\(result\);\s*return result\.value;\s*};\s*setDownload\({ downloadedBytes: 0, totalBytes: 0 }\);\s*return installUntilDone\(next, setDownload\)\.finally\(\(\) => setDownload\(null\)\);\s*};\s*return { install, download };\s*}/g,
    count: 2,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the download hooks used only by the three Download buttons' views",
    in: /^apps\/(?:web|mobile)\/src\//,
    pattern: /(?<!function )\buseInstallHeadlessBrowser\(/g,
    count: 3,
    max: 3,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the web download hook's install called only by its two Download buttons",
    in: /^apps\/web\/src\//,
    // Settings → Browser and the server preview's "needs a browser" notice; no other call (the cap below).
    pattern:
      /onClick={\(\) => {\s*(?:if \(environmentId === null\) return;\s*)?void browserDownload\.install\(environmentId\)/g,
    count: 2,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the web download hook's install called nowhere else",
    in: /^apps\/web\/src\//,
    pattern: /\bbrowserDownload\.install\(/g,
    count: 2,
    max: 2,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the mobile download hook's install called only by its Download button",
    in: /^apps\/mobile\/src\//,
    pattern: /onPress={\(\) => {\s*void install\(\)\.then\(/g,
    count: 1,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the mobile download hook's install called nowhere else",
    in: /^apps\/mobile\/src\//,
    pattern: /(?<![.\w])install\(\)/g,
    count: 1,
    max: 1,
  },
  ...offByDefault(
    "C9",
    "browserLocationRequestsEnabled",
    "preview sites asking for the user's location",
  ),
  {
    kind: "present",
    audit: "C9",
    what: "the desktop preview reading its location setting, off when unreadable",
    in: /^apps\/desktop\/src\//,
    pattern:
      /\bOption\.exists\(\(settings\) => settings\.browserLocationRequestsEnabled\)\),\s*Effect\.orElseSucceed\(\(\) => false\),\s*\);/,
  },
  {
    kind: "present",
    audit: "C9",
    what: "a preview site's location request refused without a prompt while the setting is off",
    in: /^apps\/desktop\/src\//,
    pattern:
      /\bconst enabled = locationRequestsEnabled;\s*if \(enabled\) \{\s*confirmOriginPermission\(webContents, permission, requestingUrl, callback\);\s*return;\s*\}\s*callback\(false\);/,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the desktop preview's location state taking the setting's value as it is",
    in: /^apps\/desktop\/src\//,
    pattern:
      /\bconst applyLocationRequestsEnabled = \(enabled: boolean\) => {\s*locationRequestsEnabled = enabled;/,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the desktop preview's location state given only the setting's value",
    in: /^apps\/desktop\/src\//,
    // Its first read, a request's own read, a settings write, and the IPC that writes the user's settings.
    pattern:
      /\blet locationRequestsEnabled = yield\* readLocationRequestsEnabled;|\bif \(writes === locationSettingsWrites\) applyLocationRequestsEnabled\(read\);|\blocationSettingsWrites \+= 1;\s*applyLocationRequestsEnabled\(enabled\);|\byield\* browserSession\.setLocationRequestsEnabled\(settings\.browserLocationRequestsEnabled\);/g,
    count: 4,
  },
  {
    kind: "present",
    audit: "C9",
    what: "the desktop preview's location state set nowhere else",
    in: /^apps\/desktop\/src\//,
    pattern: /\b(?:applyLocationRequestsEnabled|setLocationRequestsEnabled)\(/g,
    count: 3,
    max: 3,
  },
  {
    kind: "present",
    audit: "C9",
    what: "a preview site's location check refused while the setting is off",
    in: /^apps\/desktop\/src\//,
    pattern:
      /\(permission !== "geolocation" \|\| locationRequestsEnabled\) &&\s*permissionDecisions\[permission\]\.get\(permissionOrigin\(requestingOrigin\) \?\? ""\) ===\s*true\s*\);/,
  },
  {
    kind: "absent",
    audit: "C9",
    what: "the desktop preview's location requests turned on in code",
    in: /^apps\/desktop\/src\//,
    except: /\.test\.ts$/,
    pattern:
      /\b(apply|set)LocationRequestsEnabled\(\s*true\b|\blocationRequestsEnabled\s*(?:\?\?|\|\|)?=\s*true\b/,
    code: true,
  },
  {
    kind: "present",
    audit: "C9",
    what: "location among the permissions the desktop preview grants without asking",
    in: /^apps\/desktop\/src\//,
    pattern: /\bALLOWED_PREVIEW_PERMISSIONS\b[^=]*=\s*new Set\(\[[^\]]*["'`]geolocation["'`]/g,
    count: 0,
    max: 0,
  },
  {
    kind: "present",
    audit: "C3",
    what: "Publish agent activity starting off in T3 Connect onboarding",
    in: /^apps\/web\/src\//,
    pattern: /\bconst \[publishAgentActivity, setPublishAgentActivity\] = useState\(false\);/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "Publish agent activity set back to off when T3 Connect onboarding opens",
    in: /^apps\/web\/src\//,
    pattern: /\bsetPublishAgentActivity\(false\);/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "T3 Connect onboarding publishing only as its toggle says",
    in: /^apps\/web\/src\//,
    pattern: /\bmanagedTunnel: exposeEnvironment,\s*publish: publishAgentActivity,/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "the onboarding's Publish agent activity choice passed on as the preferences it saves",
    in: "packages/client-runtime/src/cloudLink.ts",
    pattern: /\bpublishAgentActivity: desired\.publish,/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "the web's preferences command sending its input as it is",
    in: "packages/client-runtime/src/cloudLink.ts",
    pattern: /typeof updateCloudPreferences>\[0\]\) =>\s*updateCloudPreferences\(input\),/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "the web's preferences request carrying the caller's Publish agent activity choice",
    in: "packages/client-runtime/src/cloudLink.ts",
    pattern:
      /\bconst { target, \.\.\.payload } = input;\s*return yield\* connectRequest\([\s\S]*?request: \({ client, headers }\) => client\.preferences\({ headers, payload }\),/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "the server's preferences route passing the request on as it is",
    in: /^apps\/server\/src\//,
    pattern:
      /\.handle\("preferences", \({ payload }\) =>\s*requireEnvironmentScope\(AuthRelayWriteScope\)\.pipe\(\s*Effect\.andThen\(toHttpError\(cloudLink\.updatePreferences\(payload\)\)\),/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "the server's preferences update saving its input as it is",
    in: /^apps\/server\/src\//,
    pattern:
      /\bfunction\* \(input: EnvironmentCloudPreferencesRequest\) {\s*yield\* savePreferences\(input\);/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "the server storing a preference as the value it's given",
    in: /^apps\/server\/src\//,
    pattern:
      /\bconst savePreference = \(name: string, value: boolean\) =>\s*secrets\s*\.set\(name, stringToBytes\(String\(value\)\)\)\s*\.pipe\(Effect\.catch\(internalError\("persist-preferences"\)\)\);/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "the server saving Publish agent activity as the preferences request says",
    in: /^apps\/server\/src\//,
    pattern: /\bsavePreference\(PUBLISH_AGENT_ACTIVITY_SECRET, input\.publishAgentActivity\);/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "the server reporting Publish agent activity off when no choice is stored",
    in: /^apps\/server\/src\//,
    // What onboarding's toggle is prefilled from, for an environment linked before the choice was stored.
    pattern:
      /\bpublishAgentActivity: Option\.isSome\(publishAgentActivity\)\s*\? bytesToString\(publishAgentActivity\.value\) === "true"\s*: false,/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "T3 Connect onboarding prefilling Publish agent activity only from the environment's own choice",
    in: /^apps\/web\/src\//,
    pattern: /\bsetPublishAgentActivity\(linkStateData\.publishAgentActivity\);/,
  },
  {
    kind: "absent",
    audit: "C3",
    what: "Publish agent activity turned on by the onboarding's code",
    pattern: /\bsetPublishAgentActivity\(\s*true\s*\)/,
    code: true,
  },
  {
    kind: "present",
    audit: "C3",
    what: "Android's Firebase auto-init off until the user turns on push",
    in: /^apps\/mobile\/modules\/.*\/AndroidManifest\.xml$/,
    pattern:
      /<meta-data android:name="firebase_messaging_auto_init_enabled" android:value="false" \/>/,
  },
  {
    kind: "present",
    audit: "C3",
    what: "Android's Firebase auto-init turned on in a manifest element, on one line or several",
    in: /^apps\/mobile\/.*\.xml$/,
    pattern:
      /<meta-data\b[^>]*(firebase_messaging_auto_init_enabled["'][^>]*android:value\s*=\s*["']true["']|android:value\s*=\s*["']true["'][^>]*firebase_messaging_auto_init_enabled["'])/g,
    count: 0,
    max: 0,
  },
  {
    kind: "absent",
    audit: "C3",
    what: "Android's Firebase auto-init turned on",
    pattern:
      /\bsetAutoInitEnabled\(\s*true\b|\bisAutoInitEnabled\s*=\s*true\b|firebase_messaging_auto_init_enabled\b.*\btrue\b/,
    code: true,
  },
  {
    kind: "absent",
    audit: "C19",
    what: "MCP server icon lookups, which fetch a server's favicon or open an MCP session for its icon (GEN-54)",
    pattern: /\bLayer\.(provide|provideMerge|merge|mergeAll)\([^)]*\bMcpServerIcons\.layer\b/,
    code: true,
  },
  {
    kind: "present",
    audit: "C19",
    what: "MCP servers asked for their sign-in status only while the gateway can sign them in (GEN-54)",
    in: "apps/server/src/mcpApps/McpSignIn.ts",
    pattern:
      /Option\.isNone\(oauth\) \|\| unavailable !== undefined\s*\?\s*undefined\s*:\s*yield\* oauth\.value\.status\(/,
  },
  {
    kind: "present",
    audit: "C19",
    what: "no MCP sign-in status check beyond the two gated ones (GEN-54)",
    in: "apps/server/src/mcpApps/McpSignIn.ts",
    // The second, after a server is saved, is split across lines and gated by `gatewayCandidate`.
    pattern: /\boauth\.value\s*\.\s*status\(/g,
    max: 2,
  },
  {
    kind: "present",
    audit: "C19",
    what: "a saved server asked for its sign-in status only while the gateway is on (GEN-54)",
    in: "apps/server/src/mcp/mcpGatewayPolicy.ts",
    pattern: /if \(!settings\.mcpGatewayEnabled \|\| thread === null\) return undefined;/,
  },
  ...CONNECT_REMOVED,
];

// Hosts a built bundle must not contain, from shipped code or from a dependency. The source checks can't see
// into dependencies, so CI's build job runs these on its output.
export const BUNDLE_DENYLIST: ReadonlyArray<{ audit: string; what: string; pattern: RegExp }> = [
  { audit: "T1", what: "upstream's analytics ingest", pattern: /ingest\.t3\.codes/ },
  {
    audit: "U2",
    what: "upstream's model manifest",
    pattern: /pingdotgg\/t3code\/main\/apps\/server/,
  },
  { audit: "U4", what: "upstream's install script", pattern: /t3\.codes\/install/ },
  {
    audit: "C1",
    what: "T3 Tools' relay or Clerk instance, or Cloudflare's Turnstile",
    // `Y2xlcmsudDMuY29kZXMk` is clerk.t3.codes as T3 Tools' Clerk publishable key encodes it.
    pattern: /relay\.t3\.codes|clerk\.t3\.codes|Y2xlcmsudDMuY29kZXMk|challenges\.cloudflare\.com/,
  },
  { audit: "O5", what: "Google's favicon service", pattern: /google\.com\/s2\/favicons/ },
  { audit: "O10", what: "react-grab's version check", pattern: /react-grab\.com\/api\/version/ },
  {
    audit: "O9",
    what: "a jsDelivr URL naming the font package, or Bunny Fonts' or Google Fonts' CSS",
    // The package's own loader builds its jsDelivr path at run time, so fonts.ts's guards hold that one.
    // Both Google Fonts CSS APIs; react-grab's `css2?family=Geist` import is O10's.
    pattern:
      /cdn\.jsdelivr\.net\/npm\/@betteroffice\/fonts|fonts\.bunny\.net\/css|fonts\.googleapis\.com\/css(?!\w)|fonts\.googleapis\.com\/css2(?!\?family=Geist\b)/,
  },
  {
    audit: "O10",
    what: "react-grab's Google Fonts import",
    pattern: /fonts\.googleapis\.com\/css2\?family=Geist/,
  },
];

const matchesPath = (match: PathMatch, path: string) =>
  typeof match === "string"
    ? path === match || (match.endsWith("/") && path.startsWith(match))
    : match.test(path);

// A patch's added lines start with `+`, so a commented-out line there is a comment too.
// `#` starts a comment in shell, YAML, Ruby, TOML and Gradle's neighbours, but a private member in JS and TS.
const C_COMMENT_LINE = /^\+?\s*(\/\/|\/\*|\*)/;
const HASH_COMMENT_LINE = /^\+?\s*(\/\/|\/\*|\*|#)/;
const XML_COMMENT_LINE = /^\+?\s*<!--/;
const commentLine = (path: string) =>
  /\.([cm]?[jt]sx?|kt|kts|swift|java|patch|css)$/.test(path)
    ? C_COMMENT_LINE
    : path.endsWith(".xml")
      ? XML_COMMENT_LINE
      : HASH_COMMENT_LINE;

/** A line up to a trailing `// comment`: a `//` after whitespace, outside any quotes (so not a URL's). */
function withoutTrailingComment(line: string): string {
  for (const match of line.matchAll(/(^|\s)\/\//g)) {
    const before = line.slice(0, match.index + match[1]!.length);
    if (['"', "'", "`"].every((quote) => (before.split(quote).length - 1) % 2 === 0)) return before;
  }
  return line;
}

// Block comments, JSX's `{/* ... */}` included, are blanked keeping their line breaks, then comment lines and
// trailing `//` comments go. A `/*` inside a string can blank too much, which makes a required setting look
// missing: a loud failure, never a silent pass.
const blankComments = (text: string, comment: RegExp) =>
  text.replace(comment, (found) => found.replace(/[^\n]/g, ""));
// A `/*` opens a comment only where code could start one, after a space, a line start (or a patch's added-line
// `+`) or `(,;{[`; in a
// string or glob such as `${origin}/*` or "*/*", it's text, so the code after it still counts.
const BLOCK_COMMENT = /(?<=^\+?|[\s(,;{[])\/\*[\s\S]*?\*\//gm;
const withoutXmlComments = (text: string) => blankComments(text, /<!--[\s\S]*?-->/g);

const withoutComments = (path: string, text: string) =>
  (path.endsWith(".xml") ? withoutXmlComments(text) : blankComments(text, BLOCK_COMMENT))
    .split("\n")
    .filter((line) => !commentLine(path).test(line))
    .map(withoutTrailingComment)
    .join("\n");

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** pnpm-workspace.yaml's patchedDependencies: each package spec and the patch file it applies. */
export function patchedDependencies(workspace: string): Map<string, string> {
  const block =
    /^patchedDependencies:\n((?:[ \t]+.*\n|[ \t]*\n|#.*\n)*)/m.exec(workspace)?.[1] ?? "";
  return new Map(
    Array.from(
      block.matchAll(/^[ \t]+["']?([^"'\s#]+?)["']?:[ \t]*["']?([^"'\s#]+)["']?/gm),
      ([, spec, file]) => [spec!, file!],
    ),
  );
}

/** The patch files pnpm-workspace.yaml's patchedDependencies applies to `name`, at any version. */
export function patchFiles(workspace: string, name: string): Array<string> {
  return [...patchedDependencies(workspace)]
    .filter(([spec]) => spec === name || spec.startsWith(`${name}@`))
    .map(([, file]) => file);
}

/** The workspace's package.json files: the root's and each pnpm-workspace.yaml package's. */
export function workspaceManifests(paths: ReadonlyArray<string>, workspace: string): Array<string> {
  const block = /^packages:\n((?:[ \t]+-.*\n?|[ \t]*\n|[ \t]*#.*\n)*)/m.exec(workspace)?.[1] ?? "";
  const globs = Array.from(
    block.matchAll(/^[ \t]+-\s*["']?([^"'\s]+)["']?/gm),
    (match) => match[1]!,
  )
    .filter((glob) => !glob.startsWith("!"))
    .map((glob) => {
      // `**` spans any number of folders, `*` one name.
      const source = glob
        .replaceAll(".", "\\.")
        .split("/**")
        .map((part) => part.replaceAll("*", "[^/]+"))
        .join("(?:/[^/]+)*");
      return new RegExp(`^${source}/package\\.json$`);
    });
  return paths.filter((path) => path === "package.json" || globs.some((re) => re.test(path)));
}

function directDependencies(tree: SourceTree): Set<string> {
  const names = new Set<string>();
  for (const path of workspaceManifests(tree.paths, tree.read("pnpm-workspace.yaml") ?? "")) {
    const manifest = JSON.parse(tree.read(path) ?? "{}");
    for (const field of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      for (const [name, spec] of Object.entries<string>(manifest[field] ?? {})) {
        names.add(name);
        // An alias, `"name": "npm:real@1.0.0"`, depends on the real package.
        const real = /^npm:((?:@[^/@\s]+\/)?[^@\s]+)/.exec(spec)?.[1];
        if (real !== undefined) names.add(real);
      }
    }
  }
  return names;
}

/** Every package the lockfile resolves, by name, from each of its documents' `packages:` sections. */
export function lockfilePackages(lockfile: string): Map<string, Set<string>> {
  const packages = new Map<string, Set<string>>();
  let inPackages = false;
  for (const line of lockfile.split("\n")) {
    if (/^\S/.test(line)) inPackages = line === "packages:";
    if (!inPackages) continue;
    const match = /^ {2}'?((?:@[^/@\s]+\/)?[^@\s']+)@([^':\s(]+)/.exec(line);
    if (!match) continue;
    // An alias, `name@npm:real@1.0.0`, is also the real package under its own name.
    const alias = /@npm:((?:@[^/@\s]+\/)?[^@\s']+)@([^':\s(]+)/.exec(line);
    for (const [name, version] of [match, ...(alias ? [alias] : [])].map((m) => [m[1]!, m[2]!])) {
      const versions = packages.get(name!) ?? new Set<string>();
      versions.add(version!);
      packages.set(name!, versions);
    }
  }
  return packages;
}

export function checkGuards(
  tree: SourceTree,
  guards: ReadonlyArray<Guard> = GUARDS,
): Array<Finding> {
  const findings: Array<Finding> = [];
  const shipped = tree.paths.filter(isShippedSource);
  let lockPackages: Map<string, Set<string>> | undefined;
  let direct: Set<string> | undefined;

  for (const guard of guards) {
    switch (guard.kind) {
      case "absent": {
        for (const path of guard.in === undefined
          ? shipped
          : tree.paths.filter((p) => matchesPath(guard.in!, p))) {
          if (guard.except !== undefined && matchesPath(guard.except, path)) continue;
          const raw = tree.read(path);
          if (raw === undefined) continue;
          // An XML comment can span lines, so it's blanked first, keeping line numbers.
          const text = guard.code && path.endsWith(".xml") ? withoutXmlComments(raw) : raw;
          const lines = text.split("\n");
          lines.forEach((line, index) => {
            if (guard.code && commentLine(path).test(line)) return;
            if (guard.pattern.test(line)) {
              findings.push({
                audit: guard.audit,
                message: `${guard.what} is back`,
                path,
                line: index + 1,
              });
            }
          });
        }
        break;
      }
      case "present": {
        const where = guard.in;
        const patch = typeof where === "object" && "patchOf" in where;
        const files = patch
          ? patchFiles(tree.read("pnpm-workspace.yaml") ?? "", where.patchOf)
          : tree.paths.filter((p) => matchesPath(where, p));
        const max = guard.max ?? Number.POSITIVE_INFINITY;
        const countIn = (path: string) => {
          const text = withoutComments(path, tree.read(path) ?? "");
          return guard.pattern.global
            ? (text.match(guard.pattern)?.length ?? 0)
            : guard.pattern.test(text)
              ? 1
              : 0;
        };
        const within = (count: number) => count >= (guard.count ?? 1) && count <= max;
        if (where instanceof RegExp) {
          const count = files
            .filter(isShippedSource)
            .reduce((total, path) => total + countIn(path), 0);
          if (!within(count)) {
            findings.push({
              audit: guard.audit,
              message:
                count > max
                  ? `${guard.what}: found ${count} times, at most ${max} allowed`
                  : count > 0
                    ? `${guard.what}: found ${count} times, at least ${guard.count ?? 1} needed`
                    : `${guard.what}: no longer found`,
            });
          }
          break;
        }
        const satisfies = (path: string) => within(countIn(path));
        // Every patch pnpm applies to the package must keep the setting; elsewhere one file is enough.
        const failing = patch ? files.find((path) => !satisfies(path)) : undefined;
        // A cap with no minimum (`count: 0`) holds for a file that is gone too.
        const found = patch
          ? files.length > 0 && failing === undefined
          : files.some(satisfies) || (files.length === 0 && guard.count === 0);
        if (!found) {
          const path = patch
            ? (failing ?? "pnpm-workspace.yaml")
            : typeof where === "string"
              ? where
              : files[0];
          const count = path === undefined ? 0 : countIn(path);
          findings.push({
            audit: guard.audit,
            message:
              count > max
                ? `${guard.what}: found ${count} times, at most ${max} allowed`
                : `${guard.what}: no longer found`,
            ...(path === undefined ? {} : { path }),
          });
        }
        break;
      }
      case "noFiles": {
        for (const path of tree.paths.filter((p) => p.startsWith(guard.under))) {
          findings.push({ audit: guard.audit, message: `${guard.what} is back`, path });
        }
        break;
      }
      case "noPackage": {
        if (guard.direct) {
          direct ??= directDependencies(tree);
          for (const name of direct) {
            if (guard.name.test(name)) {
              findings.push({
                audit: guard.audit,
                message: `${guard.what}: ${name} is a dependency`,
              });
            }
          }
        } else {
          lockPackages ??= lockfilePackages(tree.read(LOCKFILE_PATH) ?? "");
          for (const name of lockPackages.keys()) {
            if (guard.name.test(name)) {
              findings.push({
                audit: guard.audit,
                message: `${guard.what}: ${name} is in ${LOCKFILE_PATH}`,
                path: LOCKFILE_PATH,
              });
            }
          }
        }
        break;
      }
    }
  }
  return findings;
}

// The host inventory: every host shipped source names, with the audit entries that cover
// the connections to it, or why the app never connects to it.

export type HostEntry =
  | {
      readonly audit: ReadonlyArray<string>;
      /**
       * For a host no shipped source names: the program the app starts that contacts it, its
       * name first, the shipped file that starts it, and, in backticks, the line of that file that
       * launches it, verbatim, quoting its name.
       */
      readonly reachedBy?: string;
    }
  | { readonly notContacted: string };

export interface Inventory {
  readonly hosts: Readonly<Record<string, HostEntry>>;
}

/** The entry ids in the audit doc, from its `#### T1. Title` headings. */
export function auditIds(markdown: string): Set<string> {
  return new Set(Array.from(markdown.matchAll(/^#### ([A-Z]\d+)\. /gm), (match) => match[1]!));
}

/** Each shipped file's hosts, with the first line that names each. */
export function hostUses(tree: SourceTree): Map<string, Array<{ path: string; line: number }>> {
  const uses = new Map<string, Array<{ path: string; line: number }>>();
  for (const path of tree.paths) {
    if (!isShippedSource(path)) continue;
    const text = tree.read(path);
    if (text === undefined) continue;
    const seen = new Set<string>();
    for (const { host, index } of hostMatches(text)) {
      if (isReservedHost(host) || seen.has(host)) continue;
      seen.add(host);
      const list = uses.get(host) ?? [];
      list.push({ path, line: lineOf(text, index) });
      uses.set(host, list);
    }
  }
  return uses;
}

export function checkInventory(tree: SourceTree): Array<Finding> {
  const findings: Array<Finding> = [];
  const raw = tree.read(INVENTORY_PATH);
  if (raw === undefined) return [{ audit: "inventory", message: "missing", path: INVENTORY_PATH }];
  const inventory: Inventory = JSON.parse(raw);
  const ids = auditIds(tree.read(AUDIT_PATH) ?? "");
  const uses = hostUses(tree);
  // The launch line reachedBy quotes, verbatim in the shipped file it names.
  const launches = (path: string, launch: string) =>
    isShippedSource(path) && (tree.read(path) ?? "").includes(launch);

  for (const [host, list] of uses) {
    if (Object.hasOwn(inventory.hosts, host)) continue;
    const first = list[0]!;
    findings.push({
      audit: "inventory",
      message: `${host} is a new host: list it in ${INVENTORY_PATH} with the audit entries that cover it, or why the app never connects to it`,
      path: first.path,
      line: first.line,
    });
  }
  for (const [host, entry] of Object.entries(inventory.hosts)) {
    // Present but not a string, such as null, names no program.
    const reachedBy =
      "reachedBy" in entry
        ? typeof entry.reachedBy === "string"
          ? entry.reachedBy
          : ""
        : undefined;
    // The program's name ends at the first space or comma; the file is a repo path in the text.
    const program = reachedBy?.trim().split(/[\s,]/)[0];
    const starter = reachedBy?.match(/\b(?:apps|packages)\/[\w./-]+\.[cm]?[jt]sx?\b/)?.[0];
    // The launch line, in backticks, quoting the program's name.
    const launch = reachedBy?.match(/`([^`]+)`/)?.[1];
    if (program === "") {
      findings.push({
        audit: "inventory",
        message: `${host} names no program in "reachedBy"`,
        path: INVENTORY_PATH,
      });
    } else if (program !== undefined && starter === undefined) {
      findings.push({
        audit: "inventory",
        message: `${host}: "reachedBy" names no file that starts ${program}`,
        path: INVENTORY_PATH,
      });
    } else if (
      program !== undefined &&
      (launch === undefined ||
        (!launch.includes(`"${program}"`) && !launch.includes(`'${program}'`)))
    ) {
      findings.push({
        audit: "inventory",
        message: `${host}: "reachedBy" quotes no line of ${starter} that launches ${program}, in backticks`,
        path: INVENTORY_PATH,
      });
    } else if (program !== undefined && !launches(starter!, launch!)) {
      findings.push({
        audit: "inventory",
        message: `${host} is reached by ${program}, which ${starter} no longer starts: remove it from ${INVENTORY_PATH}`,
        path: INVENTORY_PATH,
      });
    }
    if ("notContacted" in entry && reachedBy !== undefined) {
      findings.push({
        audit: "inventory",
        message: `${host} is listed as not contacted, yet "reachedBy" says a program reaches it`,
        path: INVENTORY_PATH,
      });
    }
    if (!uses.has(host) && reachedBy === undefined) {
      findings.push({
        audit: "inventory",
        message: `${host} is no longer named in shipped source: remove it from ${INVENTORY_PATH}`,
        path: INVENTORY_PATH,
      });
    }
    if ("audit" in entry) {
      if (entry.audit.length === 0) {
        findings.push({
          audit: "inventory",
          message: `${host} names no audit entry`,
          path: INVENTORY_PATH,
        });
      }
      for (const id of entry.audit) {
        if (!ids.has(id)) {
          findings.push({
            audit: "inventory",
            message: `${host}: ${id} is not an entry in ${AUDIT_PATH}; add one there first`,
            path: INVENTORY_PATH,
          });
        }
      }
    } else if (!("notContacted" in entry) || entry.notContacted.trim() === "") {
      findings.push({
        audit: "inventory",
        message: `${host} needs either "audit" ids or a "notContacted" reason`,
        path: INVENTORY_PATH,
      });
    }
  }
  return findings;
}

/** Built files that name a host on the bundle denylist. */
export function scanBundle(files: Iterable<{ path: string; text: string }>): Array<Finding> {
  const findings: Array<Finding> = [];
  for (const { path, text } of files) {
    for (const entry of BUNDLE_DENYLIST) {
      const match = entry.pattern.exec(text);
      if (match) {
        findings.push({
          audit: entry.audit,
          message: `${entry.what} is in a built bundle`,
          path,
          line: lineOf(text, match.index),
        });
      }
    }
  }
  return findings;
}

export function formatFinding(finding: Finding): string {
  const where = finding.path ? `${finding.path}${finding.line ? `:${finding.line}` : ""}: ` : "";
  return `${where}[${finding.audit}] ${finding.message}`;
}
