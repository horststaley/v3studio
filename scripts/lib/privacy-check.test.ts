// oxlint-disable effecttsgo/node-builtin-import -- builds fixture repositories with git and node:fs the way the check reads them.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import {
  AUDIT_PATH,
  GUARDS,
  HOSTED_APP_LITERAL_USES,
  HOSTED_APP_URL_USES,
  PREVIEW_WEB_PREFERENCES_USES,
  WEB_IMAGE_GATE_USE_COUNT,
  auditIds,
  INVENTORY_PATH,
  checkGuards,
  checkInventory,
  hostsIn,
  isReservedHost,
  isShippedSource,
  lockfilePackages,
  scanBundle,
  type Guard,
  type SourceTree,
} from "./privacy-check.ts";
import { addedLines, syncReport } from "./privacy-report.ts";

const root = NodePath.resolve(import.meta.dirname, "../..");
const repoPaths = NodeChildProcess.execFileSync("git", ["ls-files", "-z"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 1024 * 1024 * 1024,
})
  .split("\0")
  .filter((path) => path !== "" && NodeFS.existsSync(NodePath.join(root, path)));
const cache = new Map<string, string | undefined>();
const readRepo = (path: string) => {
  if (!cache.has(path)) {
    let text: string | undefined;
    try {
      const bytes = NodeFS.readFileSync(NodePath.join(root, path));
      text = bytes.includes(0) ? undefined : bytes.toString("utf8");
    } catch {
      text = undefined;
    }
    cache.set(path, text);
  }
  return cache.get(path);
};

type Change =
  | { readonly add: string; readonly text: string }
  | { readonly edit: string; readonly from: string; readonly to: string };

/** The repository as committed, with `changes` applied on top. */
function treeWith(...changes: ReadonlyArray<Change>): SourceTree {
  const overlay = new Map<string, string>();
  for (const change of changes) {
    if ("add" in change) {
      overlay.set(change.add, change.text);
    } else {
      const text = overlay.get(change.edit) ?? readRepo(change.edit);
      assert.isDefined(text, `${change.edit} exists`);
      assert.include(text, change.from, `${change.edit} still contains the text the test changes`);
      overlay.set(change.edit, text!.replace(change.from, change.to));
    }
  }
  return {
    paths: [...new Set([...repoPaths, ...overlay.keys()])],
    read: (path) => overlay.get(path) ?? readRepo(path),
  };
}

const add = (path: string, text: string): Change => ({ add: path, text });
const edit = (path: string, from: string, to: string): Change => ({ edit: path, from, to });
const drop = (path: string, line: string): Change => edit(path, line, "");

const PR_MARKDOWN = "apps/web/src/components/pullRequest/PullRequestMarkdown.tsx";
const serverProbe = (text: string) => add("apps/server/src/privacyProbe.ts", text);

const SETTINGS = "packages/contracts/src/settings.ts";
const HTTP = "apps/server/src/http.ts";
const PREVIEW_BROWSER = "apps/server/src/preview/PreviewBrowser.ts";
const BROWSER_SESSION = "apps/desktop/src/preview/BrowserSession.ts";
const CONNECT_ONBOARDING = "apps/web/src/components/cloud/ConnectOnboardingDialog.tsx";
const CHECK_AGENTS_WEB = "apps/web/src/components/settings/CheckAgentsNowRow.tsx";
const CHECK_AGENTS_MOBILE =
  "apps/mobile/src/features/settings/SettingsEnvironmentDetailRouteScreen.tsx";
const ANDROID_MANIFEST =
  "apps/mobile/modules/t3-agent-notifications/android/src/main/AndroidManifest.xml";
const UPSTREAM_SCHEMA_URL = ["https://t3.codes", "schema/t3.json"].join("/");
const lockfileWith = (key: string) =>
  edit(
    "pnpm-lock.yaml",
    "\npackages:\n\n  2g@",
    `\npackages:\n\n  ${key}:\n    resolution: {integrity: sha512-x}\n\n  2g@`,
  );

// One change per guard that brings back what it guards. Each names its guard by `what`, and by file where
// several guards share a `what`.
const CASES: ReadonlyArray<{ what: string; in?: string; change: ReadonlyArray<Change> }> = [
  {
    what: "upstream's analytics ingest",
    change: [serverProbe(`const host = "https://ingest.t3.codes/batch/";`)],
  },
  {
    what: "a PostHog project key",
    change: [serverProbe(`const key = "phc_abcdefghijklmnopqrstuvwxyz0123";`)],
  },
  {
    what: "the analytics switches",
    change: [serverProbe(`process.env.T3CODE_TELEMETRY_ENABLED;`)],
  },
  { what: "the analytics service", change: [serverProbe(`export class AnalyticsService {}`)] },
  {
    what: "the analytics code",
    change: [add("apps/server/src/telemetry/Identify.ts", "export {};")],
  },
  {
    what: "the client owner and device IDs",
    change: [add("apps/web/src/privacyProbe.ts", `url.searchParams.set("clientDevice", id);`)],
  },
  { what: "agent feedback reports", change: [serverProbe(`const tool = "t3_feedback";`)] },
  {
    what: "the feedback service",
    change: [add("apps/server/src/feedback/FeedbackStore.ts", "export {};")],
  },
  {
    what: "T3 Connect relay tracing",
    change: [serverProbe(`import { relayTracing } from "./relayTracing.ts";`)],
  },
  {
    what: "mobile connection traces",
    change: [add("apps/mobile/src/privacyProbe.ts", "process.env.EXPO_PUBLIC_OTLP_TRACES_URL;")],
  },
  {
    what: "mobile performance metrics and crash reports",
    change: [add("apps/mobile/src/privacyProbe.ts", `import { observe } from "expo-observe";`)],
  },
  { what: "expo-observe", change: [lockfileWith("expo-observe@58.0.19")] },
  ...[
    "apps/web/src/components/clerk/BrowserManagedAuthShell.tsx",
    "apps/web/src/components/clerk/ElectronManagedAuthShell.tsx",
    "apps/mobile/src/features/cloud/CloudAuthProvider.tsx",
  ].map((file) => ({
    what: "ClerkProvider with telemetry={false}",
    in: file,
    change: [drop(file, "telemetry={false}")],
  })),
  {
    what: "the native Clerk SDKs started with telemetry off (Android)",
    change: [
      edit(
        "patches/@clerk__expo-native-components@1.1.3.patch",
        "telemetryEnabled = false",
        "telemetryEnabled = true",
      ),
    ],
  },
  {
    what: "the native Clerk SDKs' telemetry turned on in a patch",
    change: [
      edit(
        "patches/@clerk__expo-native-components@1.1.3.patch",
        "telemetryEnabled = false)\n",
        "telemetryEnabled = false)\n+        if (BuildConfig.DEBUG) options.telemetryEnabled = true\n",
      ),
    ],
  },
  {
    what: "the native Clerk SDKs started with telemetry off (iOS)",
    change: [
      edit(
        "patches/@clerk__expo-native-components@1.1.3.patch",
        "telemetryEnabled: false,\n",
        "telemetryEnabled: true,\n",
      ),
      edit(
        "patches/@clerk__expo-native-components@1.1.3.patch",
        "telemetryEnabled: false,\n",
        "telemetryEnabled: true,\n",
      ),
    ],
  },
  {
    what: "the Cursor SDK's analytics events dropped (its require and import builds)",
    change: [
      edit(
        "patches/@cursor__sdk@1.7.0.patch",
        "function Z(t,r,e){}async function tt(",
        "function Z(t,r,e){const n=(0,H.Lc)(t);}async function tt(",
      ),
    ],
  },
  {
    what: "the Cursor SDK's analytics events dropped (its Bun build)",
    change: [
      edit(
        "patches/@cursor__sdk@1.7.0.patch",
        "function OA(e,t,r){}async function DA(",
        "function OA(e,t,r){let n=r_(e);}async function DA(",
      ),
    ],
  },
  {
    what: "an analytics or crash-reporting SDK",
    change: [lockfileWith("'@sentry/browser@9.0.0'")],
  },
  ...["'@rollbar/react@0.12.0'", "sentry-expo@7.2.0", "datadog-metrics@2.1.0"].map((key) => ({
    what: "an analytics or crash-reporting SDK",
    change: [lockfileWith(key)],
  })),
  {
    what: "Statsig as the fork's own dependency (the Cursor SDK's own copy is known)",
    change: [
      edit(
        "apps/server/package.json",
        `"dependencies": {`,
        `"dependencies": {\n    "@statsig/js-client": "3.31.0",`,
      ),
    ],
  },
  ...[
    ["AZURE_CORE_COLLECT_TELEMETRY", "no"],
    ["GLAB_SEND_TELEMETRY", "0"],
    ["GH_TELEMETRY", "0"],
    ["HOMEBREW_NO_ANALYTICS", "1"],
    ["SRC_NO_TELEMETRY", "1"],
    ["DISABLE_TELEMETRY", "1"],
    ["DISABLE_ERROR_REPORTING", "1"],
    ["ORIGIN_NO_TELEMETRY", "1"],
    ["GRAPHITE_DISABLE_TELEMETRY", "1"],
    ["KIRO_DISABLE_TELEMETRY", "1"],
    ["COPILOT_TELEMETRY_DISABLED", "true"],
  ].map(([name, value]) => ({
    what: `${name}=${value} in cliTelemetryOptOuts.ts's table`,
    change: [drop("apps/server/src/cliTelemetryOptOuts.ts", `  ${name}: "${value}",\n`)],
  })),
  {
    what: "the server applying the CLIs' telemetry switches at start",
    change: [drop("apps/server/src/bin.ts", "applyCliTelemetryOptOuts(process.env);")],
  },
  {
    what: "Codex started with analytics off",
    change: [
      edit(
        "apps/server/src/provider/codexLaunchArgs.ts",
        `"analytics.enabled=false"`,
        `"analytics.enabled=true"`,
      ),
    ],
  },
  {
    what: "Codex's app server started with the analytics-off arguments",
    change: [
      drop(
        "apps/server/src/provider/codexLaunchArgs.ts",
        "...codexAnalyticsOffArgs(args, configSetsAnalytics),",
      ),
    ],
  },
  ...["apps/server/src/textGeneration/CodexTextGeneration.ts", "apps/server/src/cli/triage.ts"].map(
    (file) => ({
      what: "Codex's one-off runs started with the analytics-off arguments",
      in: file,
      change: [drop(file, "...analyticsOff,")],
    }),
  ),
  ...[
    "packages/source-control-tanstack-source/src/server/TanStackSourceCredentials.ts",
    "packages/source-control-tanstack-source/src/server/TanStackSourceSourceControlProvider.ts",
  ].map((file) => ({
    what: "SRC_NO_TELEMETRY=1 on the `src auth` commands",
    in: file,
    change: [edit(file, `SRC_NO_TELEMETRY: "1"`, `SRC_NO_TELEMETRY: "0"`)],
  })),
  ...[
    ["GITEA_CLI_NO_UPDATE_NOTIFIER", "1"],
    ["GH_NO_UPDATE_NOTIFIER", "1"],
    ["GH_NO_EXTENSION_UPDATE_NOTIFIER", "1"],
    ["GLAB_CHECK_UPDATE", "0"],
  ].map(([name, value]) => ({
    what: `${name}=${value} in cliUpdateCheckOptOuts.ts's table`,
    change: [drop("apps/server/src/cliUpdateCheckOptOuts.ts", `  ${name}: "${value}",\n`)],
  })),
  {
    what: "the server applying the forge CLIs' update-check switches at start",
    change: [drop("apps/server/src/bin.ts", "applyCliUpdateCheckOptOuts(process.env);")],
  },
  {
    what: "az's discovery probe reading its installed version, not `az --version`",
    change: [
      edit(
        "packages/source-control-azure-devops/src/server/AzureDevOpsSourceControlProvider.ts",
        `versionArgs: ["version", "--output", "yaml"],`,
        `versionArgs: ["--version"],`,
      ),
    ],
  },
  ...[
    ["DISABLE_AUTOUPDATER", "1"],
    ["OPENCODE_DISABLE_AUTOUPDATE", "true"],
    ["PI_SKIP_VERSION_CHECK", "1"],
    ["KIRO_NO_AUTO_UPDATE", "1"],
  ].map(([name, value]) => ({
    what: `${name}=${value} in instanceEnvironment.ts's table`,
    change: [
      drop("packages/provider-core/src/server/instanceEnvironment.ts", `  ${name}: "${value}",\n`),
    ],
  })),
  {
    what: "the provider sessions' environment applying PROVIDER_UPDATE_CHECK_OPT_OUTS",
    change: [
      edit(
        "packages/provider-core/src/server/instanceEnvironment.ts",
        "Object.entries(PROVIDER_UPDATE_CHECK_OPT_OUTS)",
        "Object.entries({})",
      ),
    ],
  },
  {
    what: "the provider update-check switches turned off anywhere but the user's own terminal",
    change: [
      add(
        "apps/server/src/provider/privacyProbe.ts",
        "yield* mergeProviderInstanceEnvironment(environment, process.env, { updateCheckOptOuts: false });\n",
      ),
    ],
  },
  {
    what: "MUSE_NO_AUTO_UPDATE=1 on Muse sessions",
    change: [
      drop("packages/provider-muse/src/server/capabilities.ts", `MUSE_NO_AUTO_UPDATE: "1",`),
    ],
  },
  {
    what: "Firebase Messaging's delivery metrics to Firelog off on Android",
    change: [
      edit(
        "apps/mobile/modules/t3-agent-notifications/android/src/main/AndroidManifest.xml",
        `android:name="delivery_metrics_exported_to_big_query_enabled" android:value="false"`,
        `android:name="delivery_metrics_exported_to_big_query_enabled" android:value="true"`,
      ),
    ],
  },
  // T3 Connect, removed by GEN-33.
  {
    what: "the server's relay URL setting replaced by a config that always fails",
    change: [
      edit(
        "apps/server/src/cloud/publicConfig.ts",
        "export const relayUrlConfig: Config.Config<string> = connectRemoved;",
        "export const relayUrlConfig = makeRelayUrlConfig();",
      ),
    ],
  },
  {
    what: "the CLI's Clerk sign-in setting replaced by a config that always fails",
    change: [
      edit(
        "apps/server/src/cloud/publicConfig.ts",
        "export const cloudCliOAuthConfig: Config.Config<CloudCliOAuthConfig> = connectRemoved;",
        "export const cloudCliOAuthConfig = makeCloudCliOAuthConfig();",
      ),
    ],
  },
  {
    what: "the config that always fails, with no setting read",
    change: [
      edit(
        "apps/server/src/cloud/publicConfig.ts",
        "const connectRemoved = Config.fail(",
        `const connectRemoved = Config.NonEmptyString("T3CODE_RELAY_URL").pipe(Config.orElse(() => Config.fail(`,
      ),
    ],
  },
  {
    what: "the server's T3 Connect config switch set off",
    change: [
      edit(
        "apps/server/src/cloud/hasCloudPublicConfig.ts",
        "export const hasCloudPublicConfig = false;",
        "export const hasCloudPublicConfig = Boolean(process.env.T3CODE_RELAY_URL);",
      ),
    ],
  },
  {
    what: "the server's T3 Connect switch defined anywhere but its own module",
    change: [
      edit(
        "apps/server/src/cloud/publicConfig.ts",
        "export { hasCloudPublicConfig };",
        "export const hasCloudPublicConfig = buildTimeRelayUrl.length > 0;",
      ),
    ],
  },
  {
    what: "a relay URL or Clerk setting read by the server's own config factories outside tests",
    change: [serverProbe(`const relayUrl = yield* makeRelayUrlConfig();`)],
  },
  {
    what: "a relay URL or Clerk setting read from the environment",
    change: [serverProbe(`const relayUrl = yield* Config.NonEmptyString("T3CODE_RELAY_URL");`)],
  },
  {
    what: "the relay URL and Clerk settings dropped from what builds get",
    change: [
      edit(
        "scripts/lib/public-config.ts",
        "([name]) => !CONNECT_SETTING.test(name),",
        "([name]) => name !== undefined,",
      ),
    ],
  },
  {
    what: "the relay URL and Clerk settings taken out of the build's own environment",
    change: [
      edit(
        "scripts/lib/public-config.ts",
        "if (CONNECT_SETTING.test(name)) delete process.env[name];",
        "if (CONNECT_SETTING.test(name)) continue;",
      ),
    ],
  },
  {
    what: "a relay URL or Clerk setting in .env.example",
    change: [
      edit(
        ".env.example",
        "# Do not add",
        "T3CODE_RELAY_URL=https://relay.example.test\n# Do not add",
      ),
    ],
  },
  {
    what: "T3 Connect refused by every running server's policy",
    change: [
      edit(
        "apps/server/src/policy/ManagedPolicy.ts",
        "return ManagedPolicy.of({ ...policy, connectRemoved: true });",
        "return policy;",
      ),
    ],
  },
  {
    what: "the policy's Connect check refusing a server marked connectRemoved",
    change: [
      edit("apps/server/src/policy/managedLimits.ts", "policy.connectRemoved !== true &&", ""),
    ],
  },
  {
    what: "the relay's users reading no stored link without Connect",
    change: [
      edit(
        "apps/server/src/server.ts",
        "AgentAwarenessRelay.layer.pipe(Layer.provide(layerSecretsWithoutConnect))",
        "AgentAwarenessRelay.layer",
      ),
    ],
  },
  {
    what: "the relay client without Connect reporting cloudflared missing instead of running it",
    change: [
      edit(
        "apps/server/src/server.ts",
        'resolve: Effect.succeed({ status: "missing", version: RelayClient.CLOUDFLARED_VERSION }),',
        "",
      ),
    ],
  },
  {
    what: "the scheduled tasks' relay webhook URL built from no stored link without Connect",
    change: [
      edit(
        "apps/server/src/server.ts",
        "\n).pipe(Layer.provide(layerSecretsWithoutConnect));",
        "\n);",
      ),
    ],
  },
  {
    what: "every stored relay setting in the set a server without Connect hides",
    change: [
      edit(
        "apps/server/src/cloud/secretsWithoutConnect.ts",
        "new Set([\n  RELAY_URL_SECRET,\n",
        "new Set([\n",
      ),
    ],
  },
  {
    what: "every stored relay setting in the set a server without Connect hides",
    change: [
      edit(
        "apps/server/src/cloud/secretsWithoutConnect.ts",
        "  CLOUD_MINT_PUBLIC_KEY,\n]);",
        "]);",
      ),
    ],
  },
  {
    what: "stored relay settings hidden from a server without Connect",
    change: [
      edit(
        "apps/server/src/cloud/secretsWithoutConnect.ts",
        "if (CONNECT_SECRETS.has(name)) return Option.none<Uint8Array>();",
        "",
      ),
    ],
  },
  {
    what: "a server marked as allowed T3 Connect",
    change: [serverProbe(`const policy = { ...managedPolicy, connectRemoved: false };`)],
  },
  {
    what: "the CLI's connect command added only where tests ask for it",
    change: [
      edit(
        "apps/server/src/binCli.ts",
        "    ...(cloudEnabled\n      ? [",
        "    ...(true\n      ? [",
      ),
    ],
  },
  {
    what: "a connect command outside T3 Connect's own CLI module",
    change: [serverProbe(`export const connect = Command.make("connect", {});`)],
  },
  {
    what: "T3 Tools' relay service",
    change: [add("infra/relay/package.json", `{ "name": "t3code-relay" }`)],
  },
  ...[
    "deploy-relay.yml",
    "relay-preview.yml",
    "relay-preview-cleanup.yml",
    "desktop-macos-preview.yml",
    "desktop-macos-preview-publish.yml",
  ].map((name) => ({
    what: `the relay or macOS preview workflow ${name}`,
    change: [add(`.github/workflows/${name}`, "on: workflow_dispatch\n")],
  })),
  {
    what: "the desktop app's script sources without Clerk or Cloudflare's Turnstile",
    change: [
      edit(
        "apps/desktop/src/electron/ElectronProtocol.ts",
        `const scriptSources = ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'"];`,
        `const scriptSources = ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'", clerkOrigin];`,
      ),
    ],
  },
  {
    what: "Cloudflare's Turnstile, which only Clerk's sign-in loads",
    change: [
      add(
        "apps/desktop/src/privacyProbe.ts",
        `const turnstile = "https://challenges.cloudflare.com";`,
      ),
    ],
  },
  ...["apps/web/package.json", "apps/desktop/package.json", "apps/mobile/package.json"].map(
    (file) => ({
      what: "the Clerk SDK kept out of the app's runtime dependencies",
      in: file,
      change: [
        edit(
          file,
          `  "dependencies": {\n`,
          `  "dependencies": {\n    "@clerk/shared": "catalog:",\n`,
        ),
      ],
    }),
  ),
  {
    what: "the web build resolving the Clerk SDK to its stand-in",
    change: [
      edit(
        "apps/web/vite.config.ts",
        String.raw`find: /^@clerk\/(react|electron\/react|electron\/passkeys)$/,`,
        String.raw`find: /^@clerk\/(electron\/react|electron\/passkeys)$/,`,
      ),
    ],
  },
  {
    what: "the desktop bundles resolving the Clerk SDK to its stand-in",
    change: [
      edit(
        "apps/desktop/vite.config.ts",
        "plugins: [rawAssets, clerkRemoved(), rebrandPlugin()],",
        "plugins: [rawAssets, rebrandPlugin()],",
      ),
    ],
  },
  {
    what: "the desktop stand-in for the Clerk SDK resolving every @clerk/electron import",
    change: [
      edit(
        "apps/desktop/vite.config.ts",
        String.raw`return /^@clerk\/electron(\/|$)/.test(id)`,
        String.raw`return /^@clerk\/electron$/.test(id)`,
      ),
    ],
  },
  {
    what: "the desktop preload check failing on Clerk's bridge",
    change: [
      edit(
        "apps/desktop/scripts/verify-preload-bundle.mjs",
        "if (clerkGlobals.length > 0) {",
        "if (clerkGlobals.length > 1) {",
      ),
    ],
  },
  {
    what: "Clerk's passkey binaries staged into the desktop app",
    change: [
      edit(
        "scripts/build-desktop-artifact.ts",
        "  yield* stageKeyringNativeBinaries(stageAppDir, options.platform, options.arch);",
        "  yield* stageClerkPasskeyNativeBinaries(stageAppDir, options.platform, options.arch);\n  yield* stageKeyringNativeBinaries(stageAppDir, options.platform, options.arch);",
      ),
    ],
  },
  {
    what: "the mobile app resolving @clerk/expo to its stand-in",
    change: [
      edit(
        "apps/mobile/metro.base.js",
        String.raw`/^@clerk\/expo(\/|$)/.test(moduleName)`,
        String.raw`/^@clerk\/expo$/.test(moduleName)`,
      ),
    ],
  },
  {
    what: "the Android app resolving expo-notifications to its stand-in",
    change: [
      edit(
        "apps/mobile/metro.base.js",
        `platform === "android" && moduleName === "expo-notifications",`,
        `platform === "web" && moduleName === "expo-notifications",`,
      ),
    ],
  },
  {
    what: "Metro taking the stand-ins before any other resolver",
    change: [
      edit(
        "apps/mobile/metro.base.js",
        "if (removed !== undefined) return",
        "if (removed === null) return",
      ),
    ],
  },
  {
    what: "Clerk's native components kept out of iOS autolinking",
    change: [
      edit(
        "apps/mobile/package.json",
        `"@clerk/expo-native-components",\n          "react-native-pdf-jsi"`,
        `"react-native-pdf-jsi"`,
      ),
    ],
  },
  {
    what: "Clerk, expo-notifications and the agent notifications module kept out of Android autolinking",
    change: [
      edit(
        "apps/mobile/package.json",
        `"expo-notifications",\n          "t3-agent-notifications"`,
        `"t3-agent-notifications"`,
      ),
    ],
  },
  {
    what: "Clerk's config plugin, or its clerk.t3.codes domains, in the mobile app config",
    change: [
      edit(
        "apps/mobile/app.config.ts",
        `    "expo-web-browser",\n`,
        `    ["@clerk/expo", { theme: "./clerk-theme.json" }],\n    "expo-web-browser",\n`,
      ),
    ],
  },
  {
    what: "a Google services file, which only Firebase Messaging read, in the mobile app config",
    change: [
      edit(
        "apps/mobile/app.config.ts",
        "    // without them (GEN-33).\n",
        '    // without them (GEN-33).\n    googleServicesFile: "./google-services.json",\n',
      ),
    ],
  },
  {
    what: "the Agent Activity widget, which only T3 Connect's relay fed",
    change: [
      edit(
        "apps/mobile/app.config.ts",
        "      // No Agent Activity widget:",
        `      { name: "AgentActivity", displayName: "Agent Activity" },\n      // No Agent Activity widget:`,
      ),
    ],
  },
  {
    what: "the APK build failing when Firebase Messaging is back",
    change: [
      edit(
        ".github/workflows/android-apk.yml",
        String.raw`if grep -q 'com\.google\.firebase:firebase-messaging' <<<"$dependencies"; then`,
        "if false; then",
      ),
    ],
  },
  {
    what: "the APK build failing when a Firebase Messaging service is registered",
    change: [
      edit(
        ".github/workflows/android-apk.yml",
        String.raw`if grep -E 'com\.google\.firebase\.MESSAGING_EVENT|FirebaseMessagingService' <<<"$manifest"; then`,
        `if grep -E 'FirebaseMessagingService' <<<"$manifest"; then`,
      ),
    ],
  },
  {
    what: "the mobile app's notification settings left unopenable by a link without T3 Connect",
    change: [
      edit("apps/mobile/src/lib/appLinking.ts", "auth|notifications|waitlist", "auth|waitlist"),
    ],
  },
  {
    what: "the guest links row shown only in builds with T3 Connect",
    change: [
      edit(
        "apps/web/src/components/settings/LabsSettingsPanel.tsx",
        "{hasCloudBuildConfig() &&\n          (hasCloudPublicConfig()",
        "{(hasCloudPublicConfig()",
      ),
    ],
  },
  {
    what: "the guest links row found by settings search only in builds with T3 Connect",
    change: [
      edit(
        "apps/web/src/components/settings/settingsSearch.ts",
        `watch t3 connect tunnel")],\n    cloudBuildOnly: true,\n`,
        `watch t3 connect tunnel")],\n`,
      ),
    ],
  },
  {
    what: "the hosted MCP wizard opened from the command palette only in builds with T3 Connect",
    change: [
      edit("apps/web/src/components/CommandPalette.tsx", "  if (hasCloudBuildConfig())\n", ""),
    ],
  },
  {
    what: "the hosted MCP wizard opened from Settings only in builds with T3 Connect",
    change: [
      edit(
        "apps/web/src/components/settings/AccessClientsSettings.tsx",
        "{single === null || !hasCloudBuildConfig() ? null : (",
        "{single === null ? null : (",
      ),
    ],
  },
  {
    what: "a relay scope offered or listed in the permission pickers",
    change: [
      edit(
        "packages/shared/src/authScopeOptions.ts",
        "  // V3 Studio ships without T3 Connect, so its relay scopes are neither shown nor offered.\n",
        `  { scope: AuthRelayReadScope, title: msg("View relay"), description: msg("Inspect it.") },\n`,
      ),
    ],
  },
  {
    what: "the manual MCP approval sending users to the hidden MCP wizard",
    change: [
      edit(
        "apps/web/src/components/auth/ConnectAgentSurface.tsx",
        "Get one from Settings → Sharing & access, or",
        "Get one from Use T3 Code in another app (MCP), Settings → Sharing & access, or",
      ),
    ],
  },
  {
    what: "t3 up --connect's error naming T3 Connect",
    change: [
      edit(
        "apps/server/src/cli/up.ts",
        'userMessage: "--connect is not available in this build.",',
        'userMessage: "T3 Connect is unavailable in this build.",',
      ),
    ],
  },
  {
    what: "the mobile showcase's relay environments only in builds with T3 Connect",
    change: [
      edit(
        "apps/mobile/src/features/settings/SettingsEnvironmentsRouteScreen.tsx",
        "const SHOWCASE_CLOUD = SHOWCASE_ENABLED && hasCloudBuildConfig();",
        "const SHOWCASE_CLOUD = SHOWCASE_ENABLED;",
      ),
    ],
  },
  {
    what: "the web app offering Share with guest only in builds with T3 Connect",
    change: [
      edit(
        "apps/web/src/components/chat/guestShareAvailability.ts",
        "      hasCloudBuildConfig() &&\n",
        "",
      ),
    ],
  },
  {
    what: "the mobile thread rows offering Share with guest only in builds with T3 Connect",
    change: [
      edit(
        "apps/mobile/src/state/thread-row-permissions-atom.ts",
        "guestSharePermissionAtom: hasCloudBuildConfig()\n    ? serverEnvironment.createGuestShare.permissionAtom\n    : () => noGuestShareAtom,",
        "guestSharePermissionAtom: serverEnvironment.createGuestShare.permissionAtom,",
      ),
    ],
  },
  {
    what: "the mobile app offering Share with guest only in builds with T3 Connect",
    change: [
      edit(
        "apps/mobile/src/features/threads/useCanShareWithGuest.ts",
        "return available && hasCloudBuildConfig();",
        "return available;",
      ),
    ],
  },
  {
    what: "a webhook address note that points to T3 Connect",
    change: [
      edit(
        "packages/client-runtime/src/webhookAddress.ts",
        `msg("Only this computer can call this address.")`,
        `msg("Only this computer can call this address. Link T3 Connect for a public URL.")`,
      ),
    ],
  },
  {
    what: "`t3 up --connect` hidden from the CLI's help without T3 Connect",
    change: [
      edit(
        "apps/server/src/cli/up.ts",
        "(flag) => (hasCloudPublicConfig ? flag : Flag.withHidden(flag)),",
        "(flag) => flag,",
      ),
    ],
  },
  {
    what: "`t3 auth connect-device` left out of the CLI without T3 Connect",
    change: [
      edit(
        "apps/server/src/cli/auth.ts",
        "...(hasCloudPublicConfig ? [connectDeviceCommand] : []),",
        "connectDeviceCommand,",
      ),
    ],
  },
  {
    what: "the T3 Connect policy control left out of the admin templates without T3 Connect",
    change: [
      edit(
        "apps/server/src/policy/policyTemplates.ts",
        "  ...(hasCloudPublicConfig\n    ? [",
        "  ...(true\n    ? [",
      ),
    ],
  },
  {
    what: "Clerk loaded on the web and desktop only once T3 Connect is started",
    change: [
      edit(
        "apps/web/src/cloud/publicConfig.ts",
        "(isT3ConnectStarted() || isHostedStaticApp())",
        "true",
      ),
    ],
  },
  {
    what: "Clerk mounted on mobile only once T3 Connect is started",
    change: [
      edit(
        "apps/mobile/src/features/cloud/CloudAuthProvider.tsx",
        "if (!publishableKey || !started)",
        "if (!publishableKey)",
      ),
    ],
  },
  {
    what: "a ClerkProvider outside the gated mounts",
    change: [
      add(
        "apps/web/src/privacyProbe.tsx",
        "<ClerkProvider publishableKey={key} telemetry={false} />",
      ),
    ],
  },
  {
    what: "a model manifest fetched from GitHub",
    change: [
      serverProbe(
        `const url = "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json";`,
      ),
    ],
  },
  {
    what: "a network client in the model manifest service",
    change: [
      edit(
        "apps/server/src/provider/ModelManifest.ts",
        "\n",
        `\nimport { HttpClient } from "effect/http";\n`,
      ),
    ],
  },
  {
    what: "the server's hourly update staging switched off",
    change: [
      edit(
        "apps/server/src/cloud/selfUpdate.ts",
        "const STAGES_UPDATES_IN_BACKGROUND = false;",
        "const STAGES_UPDATES_IN_BACKGROUND = true;",
      ),
    ],
  },
  {
    what: "the fork as the CLI's release repository",
    change: [
      edit("packages/shared/src/cliRelease.ts", `"horststaley/v3studio"`, `"pingdotgg/t3code"`),
    ],
  },
  {
    what: "upstream's releases, install scripts or npm package",
    change: [
      serverProbe(
        "const feed = `https://github.com/pingdotgg/t3code/releases/download/v${version}`;",
      ),
    ],
  },
  {
    what: "the fork's releases in the shell install script",
    change: [edit("scripts/install.sh", `repo="horststaley/v3studio"`, `repo="pingdotgg/t3code"`)],
  },
  {
    what: "the fork's releases in the PowerShell install script",
    change: [
      edit("scripts/install.ps1", `$repo = "horststaley/v3studio"`, `$repo = "pingdotgg/t3code"`),
    ],
  },
  {
    what: "the fork's releases in the npm launcher",
    change: [
      edit(
        "scripts/npm-launcher/t3.mjs",
        `"https://github.com/horststaley/v3studio/releases/download"`,
        `"https://github.com/pingdotgg/t3code/releases/download"`,
      ),
    ],
  },
  {
    what: "upstream's releases, install scripts or npm package",
    change: [
      edit(
        "scripts/npm-launcher/t3.mjs",
        `"https://github.com/horststaley/v3studio/releases/download"`,
        `"https://github.com/pingdotgg/t3code/releases/download"`,
      ),
    ],
  },
  {
    what: "a hint to run upstream's `t3` npm package",
    change: [add("apps/web/src/privacyProbe.ts", `const hint = "npx t3 serve";`)],
  },
  ...[
    "npx -y t3 serve",
    "npx --yes t3 serve",
    "npm install --global --silent t3",
    "npm -g install t3",
    "npm -g i t3",
    "npm install --silent=true -g t3",
    "pnpm --silent dlx t3",
    "npm exec t3 -- serve",
    "npm exec --package=t3 -- t3",
    "npm x --package=t3 t3",
    "bun x t3 serve",
  ].map((hint) => ({
    what: "a hint to run upstream's `t3` npm package",
    change: [add("apps/web/src/privacyProbe.ts", `const hint = "${hint}";`)],
  })),
  {
    what: "a hint to run upstream's `t3` npm package",
    change: [
      add(
        "scripts/install.sh",
        'fail "t3 ${version} has no release archive for ${platform}-${arch}; releases before the self-contained CLI can only be installed with \\`npm install -g t3@${version}\\`"\n',
      ),
    ],
  },
  {
    what: "a hint to run upstream's `t3` npm package",
    change: [
      add(
        "scripts/install.ps1",
        `Fail "t3 $version has no release archive for win32-$arch; releases before the self-contained CLI can only be installed with 'npm install -g t3@$version'"\n`,
      ),
    ],
  },
  {
    what: "mobile over-the-air updates off",
    change: [
      edit(
        "apps/mobile/app.config.ts",
        "  updates: {\n    enabled: false,",
        "  updates: {\n    enabled: true,",
      ),
    ],
  },
  {
    what: "Expo's update service",
    change: [add("apps/mobile/src/privacyProbe.ts", `const url = "https://u.expo.dev/x";`)],
  },
  {
    what: "expo-updates used by the app",
    change: [add("apps/mobile/src/privacyProbe.ts", `import * as Updates from "expo-updates";`)],
  },
  {
    what: "app.t3.codes claimed as the mobile app's link domain",
    change: [
      edit(
        "apps/mobile/app.config.ts",
        "  updates: {",
        `  domains: ["applinks:app.t3.codes"],\n  updates: {`,
      ),
    ],
  },
  {
    what: "pairing links through the hosted app",
    change: [
      add(
        "apps/web/src/privacyProbe.ts",
        "export const url = buildHostedPairingUrl({ host, token });",
      ),
    ],
  },
  {
    what: "upstream's triage playbook or issue filing",
    change: [
      edit(
        ".github/triage/PLAYBOOK.md",
        "\n",
        "\nFirst fetch https://raw.githubusercontent.com/pingdotgg/t3code/main/.github/triage/PLAYBOOK.md.\n",
      ),
    ],
  },
  {
    what: "every Electron session's spellchecker set up by the bundled dictionaries, off macOS, before the app is ready",
    change: [
      drop(
        "apps/desktop/src/app/DesktopApp.ts",
        '    yield* electronApp.on("session-created", configureSpellcheck);\n',
      ),
    ],
  },
  {
    what: "every Electron session's spellchecker set up by the bundled dictionaries, off macOS, before the app is ready",
    change: [
      edit(
        "apps/desktop/src/app/DesktopApp.ts",
        'if (environment.platform !== "darwin") {\n    const configureSpellcheck',
        'if (environment.platform === "linux") {\n    const configureSpellcheck',
      ),
    ],
  },
  {
    what: "a session's dictionary download pointed at a file URL before anything else in it",
    change: [
      edit(
        "apps/desktop/src/app/DesktopSpellcheck.ts",
        "    session.setSpellCheckerDictionaryDownloadURL(downloadUrl);\n",
        "",
      ),
      edit(
        "apps/desktop/src/app/DesktopSpellcheck.ts",
        "    session.setSpellCheckerEnabled(true);\n",
        "    session.setSpellCheckerEnabled(true);\n    session.setSpellCheckerDictionaryDownloadURL(downloadUrl);\n",
      ),
    ],
  },
  {
    what: "a session's dictionary download pointed at a file URL before anything else in it",
    change: [
      edit(
        "apps/desktop/src/app/DesktopSpellcheck.ts",
        "NodeURL.pathToFileURL(bundleDir).href",
        `"https://dictionaries.example.com"`,
      ),
    ],
  },
  {
    what: "one dictionary download URL in the session setup",
    change: [
      edit(
        "apps/desktop/src/app/DesktopSpellcheck.ts",
        "    session.setSpellCheckerEnabled(true);\n",
        '    session.setSpellCheckerEnabled(true);\n    session.setSpellCheckerDictionaryDownloadURL("https://dictionaries.example.com/");\n',
      ),
    ],
  },
  {
    what: "a spellchecker dictionary download URL set anywhere else",
    change: [
      add("apps/desktop/src/privacyProbe.ts", "session.setSpellCheckerDictionaryDownloadURL(url);"),
    ],
  },
  {
    what: "the spellchecker turned on, or its languages set, outside the session setup above",
    change: [
      add("apps/desktop/src/window/privacyProbe.ts", "session.setSpellCheckerEnabled (true);\n"),
    ],
  },
  {
    what: "the spellchecker turned on, or its languages set, outside the session setup above",
    change: [
      edit(
        "apps/desktop/src/window/DesktopWindow.ts",
        "\n",
        `\nwindow.webContents.session.setSpellCheckerLanguages(["en-US"]);\n`,
      ),
    ],
  },
  {
    what: "a forge video the server can't fetch held behind the remote image gate",
    change: [edit(PR_MARKDOWN, `return assetUrl._tag === "Failure" ? (`, `return false ? (`)],
  },
  {
    what: "a video from a site no forge claims held behind the remote image gate",
    change: [
      edit(PR_MARKDOWN, "src={segment.url} alt={videoLabel}>", "src={null} alt={videoLabel}>"),
    ],
  },
  {
    what: "no video player in PR and issue bodies beyond the two the guards above hold",
    change: [
      edit(
        PR_MARKDOWN,
        "function PullRequestAttachmentLink(",
        'const probe = <MediaVideoPlayer src="https://videos.example.com/a.mp4" label="a" />;\nfunction PullRequestAttachmentLink(',
      ),
    ],
  },
  {
    what: "a third-party favicon service",
    change: [
      add(
        "apps/web/src/privacyProbe.ts",
        "const icon = `https://www.google.com/s2/favicons?domain=${host}`;",
      ),
    ],
  },
  {
    what: "the GitHub star check",
    change: [add("apps/web/src/privacyProbe.ts", `rpc("sourceControl.starred");`)],
  },
  ...[
    `rpc("sourceControl.hasStarred");`,
    "const query = `query { repository(owner: $owner, name: $name) { viewerHasStarred } }`;",
  ].map((code) => ({
    what: "the GitHub star check",
    change: [add("packages/source-control-github/src/server/privacyProbe.ts", `${code}\n`)],
  })),
  {
    what: "Office previews' fonts loaded from the app, not cdn.jsdelivr.net",
    change: [
      drop(
        "apps/web/src/components/files/office/fonts.ts",
        "configureFontCdn({ baseUrl: false });",
      ),
    ],
  },
  {
    what: "Office previews' font CDN configured once, by the switch above",
    change: [
      edit(
        "apps/web/src/components/files/office/fonts.ts",
        "configureFontCdn({ baseUrl: false });",
        "configureFontCdn({ baseUrl: false });\nconfigureFontCdn({ baseUrl: import.meta.env.VITE_FONT_CDN });",
      ),
    ],
  },
  {
    what: "Office previews' font CDN configured once, by the switch above",
    change: [
      edit(
        "apps/web/src/components/files/office/fonts.ts",
        "configureFontCdn({ baseUrl: false });",
        "configureFontCdn({ baseUrl: false });\nconfigureFontCdn ({ baseUrl: import.meta.env.VITE_FONT_CDN });",
      ),
    ],
  },
  {
    what: "an Office font load that skips fonts.ts and its CDN switch",
    change: [
      add(
        "apps/web/src/privacyProbe.ts",
        `import { loadBundledFontBytes } from "@betteroffice/fonts";`,
      ),
    ],
  },
  {
    what: "react-grab's core (react-grab.com version check, Google Fonts); import react-grab/primitives",
    change: [add("apps/desktop/src/privacyProbe.ts", `import { init } from "react-grab";`)],
  },
  // Other forms the same items come back in.
  {
    what: "GH_TELEMETRY=0 in cliTelemetryOptOuts.ts's table",
    change: [
      edit(
        "apps/server/src/cliTelemetryOptOuts.ts",
        `  GH_TELEMETRY: "0",`,
        `  // GH_TELEMETRY: "0",`,
      ),
    ],
  },
  {
    what: "MUSE_NO_AUTO_UPDATE=1 on Muse sessions",
    change: [
      edit(
        "packages/provider-muse/src/server/capabilities.ts",
        `MUSE_NO_AUTO_UPDATE: "1",`,
        `// MUSE_NO_AUTO_UPDATE: "1",`,
      ),
    ],
  },
  {
    what: "Codex started with analytics off",
    change: [
      edit(
        "apps/server/src/provider/codexLaunchArgs.ts",
        "const CODEX_ANALYTICS_OFF",
        "// const CODEX_ANALYTICS_OFF",
      ),
    ],
  },
  {
    what: "GH_TELEMETRY=0 in cliTelemetryOptOuts.ts's table",
    change: [
      edit(
        "apps/server/src/cliTelemetryOptOuts.ts",
        `  GH_TELEMETRY: "0",`,
        `  /*\n  GH_TELEMETRY: "0",\n  */`,
      ),
    ],
  },
  {
    what: "ClerkProvider with telemetry={false}",
    in: "apps/web/src/components/clerk/BrowserManagedAuthShell.tsx",
    change: [
      edit(
        "apps/web/src/components/clerk/BrowserManagedAuthShell.tsx",
        "<ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey} telemetry={false}>",
        "{/* <ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey} telemetry={false}> */}\n" +
          "<ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey}>",
      ),
    ],
  },
  {
    what: "the native Clerk SDKs started with telemetry off (Android)",
    change: [
      edit(
        "patches/@clerk__expo-native-components@1.1.3.patch",
        "+        val options = ClerkConfigurationOptions(",
        "+        // val options = ClerkConfigurationOptions(",
      ),
    ],
  },
  {
    what: "the native Clerk SDKs started with telemetry off (Android)",
    change: [
      add("patches/@clerk__expo-native-components@1.0.1.patch", "+export const version = 9;\n"),
      edit(
        "pnpm-workspace.yaml",
        `"@clerk/expo-native-components@1.1.3": patches/@clerk__expo-native-components@1.1.3.patch`,
        `"@clerk/expo-native-components@1.0.1": patches/@clerk__expo-native-components@1.0.1.patch`,
      ),
    ],
  },
  {
    what: "the native Clerk SDKs started with telemetry off (iOS)",
    change: [
      edit(
        "patches/@clerk__expo-native-components@1.1.3.patch",
        "telemetryEnabled: false,\n",
        "telemetryEnabled: true,\n",
      ),
    ],
  },
  {
    what: "Codex started with analytics off",
    change: [
      edit(
        "apps/server/src/provider/codexLaunchArgs.ts",
        `const CODEX_ANALYTICS_OFF = ["-c", "analytics.enabled=false"];`,
        `const CODEX_ANALYTICS_OFF: Array<string> = []; // ["-c", "analytics.enabled=false"]`,
      ),
    ],
  },
  {
    what: "an analytics or crash-reporting SDK in a native module or crate",
    change: [
      edit(
        "apps/mobile/modules/t3-agent-notifications/android/build.gradle",
        "  implementation 'androidx.core:core:1.17.0'",
        "  implementation 'com.google.firebase:firebase-crashlytics:19.4.0'\n  implementation 'androidx.core:core:1.17.0'",
      ),
    ],
  },
  {
    what: "an analytics or crash-reporting SDK in a native module or crate",
    change: [
      edit(
        "apps/mobile/modules/t3-web-socket/ios/T3WebSocket.podspec",
        "  s.dependency 'ExpoModulesCore'",
        "  s.dependency 'ExpoModulesCore'\n  s.dependency 'Sentry', '~> 8.0'",
      ),
    ],
  },
  {
    what: "a new Electron session, whose spellchecker is on by default",
    change: [
      add(
        "apps/desktop/src/privacyProbe.ts",
        `const oauth = session.fromPartition("persist:oauth");\n`,
      ),
    ],
  },
  {
    what: "Clerk's native instance attached on mobile only once T3 Connect is started",
    change: [
      edit(
        "apps/mobile/src/features/cloud/CloudAuthProvider.tsx",
        "if (isT3ConnectStarted()) {",
        "if (true) {",
      ),
    ],
  },
  {
    what: "Clerk's native instance created outside the gated attach",
    change: [add("apps/mobile/src/privacyProbe.ts", "getClerkInstance({ publishableKey });\n")],
  },
  ...[
    "the native Clerk SDKs started with telemetry off (Android)",
    "the native Clerk SDKs started with telemetry off (iOS)",
  ].map((what) => ({
    what,
    change: [
      add("patches/@clerk__expo-native-components@1.0.1.patch", "+export const version = 9;\n"),
      edit(
        "pnpm-workspace.yaml",
        `  "@clerk/expo-native-components@1.1.3": patches/@clerk__expo-native-components@1.1.3.patch\n`,
        `  "@clerk/expo-native-components@1.1.3": patches/@clerk__expo-native-components@1.1.3.patch\n` +
          `  "@clerk/expo-native-components@1.0.1": patches/@clerk__expo-native-components@1.0.1.patch\n`,
      ),
    ],
  })),
  ...[
    "the native Clerk SDKs started with telemetry off (Android)",
    "the native Clerk SDKs started with telemetry off (iOS)",
  ].map((what) => ({
    what,
    change: [
      add("patches/@clerk__expo-native-components@1.0.1.patch", "+export const version = 9;\n"),
      edit(
        "pnpm-workspace.yaml",
        `  "@clerk/expo-native-components@1.1.3": patches/@clerk__expo-native-components@1.1.3.patch\n`,
        `  "@clerk/expo-native-components@1.1.3": patches/@clerk__expo-native-components@1.1.3.patch\n` +
          `# The next release, pinned while it settles.\n` +
          `  "@clerk/expo-native-components@1.0.1": patches/@clerk__expo-native-components@1.0.1.patch\n`,
      ),
    ],
  })),
  {
    what: "Statsig as the fork's own dependency (the Cursor SDK's own copy is known)",
    change: [
      edit(
        "pnpm-workspace.yaml",
        "  - oxlint-plugin-t3code\n  - packages/*\n",
        "  - oxlint-plugin-t3code\n\n  # Shared code.\n  - packages/*\n",
      ),
      edit(
        "packages/shared/package.json",
        `"dependencies": {`,
        `"dependencies": {\n    "@statsig/js-client": "3.31.0",`,
      ),
    ],
  },
  {
    what: "Statsig as the fork's own dependency (the Cursor SDK's own copy is known)",
    change: [
      edit("pnpm-workspace.yaml", "  - packages/*\n", "  - packages/**\n"),
      add(
        "packages/nested/deeper/package.json",
        `{ "name": "deeper", "dependencies": { "@statsig/js-client": "3.31.0" } }\n`,
      ),
    ],
  },
  {
    what: "a new Electron session, whose spellchecker is on by default",
    change: [
      add(
        "apps/desktop/src/privacyProbe.ts",
        `class Probe {\n  #session = session.fromPartition("persist:foo");\n}\n`,
      ),
    ],
  },
  {
    what: "a new Electron session, whose spellchecker is on by default",
    change: [
      add(
        "apps/desktop/src/privacyProbe.ts",
        "new BrowserWindow({\n  webPreferences: {\n    partition:\n      `persist:oauth-${accountId}`,\n  },\n});\n",
      ),
    ],
  },
  {
    what: "a new Electron session through a partition option where the preview browser's session is made or handed on",
    change: [
      add(
        "apps/desktop/src/preview/BrowserSession.ts",
        "new BrowserWindow({\n  webPreferences: {\n    partition:\n      `persist:oauth-${accountId}`,\n  },\n});\n",
      ),
    ],
  },
  {
    what: "a new Electron session, whose spellchecker is on by default",
    change: [add("apps/desktop/src/privacyProbe.ts", "const extra = session.fromPath(dir);\n")],
  },
  {
    what: "a new Electron session, whose spellchecker is on by default",
    change: [
      add(
        "apps/desktop/src/privacyProbe.ts",
        "new BrowserWindow({ webPreferences: { partition: EXTRA_PARTITION } });\n",
      ),
    ],
  },
  ...[
    "new BrowserWindow({ webPreferences: { partition } });\n",
    "new BrowserWindow({\n  webPreferences: {\n    preload,\n    partition,\n  },\n});\n",
  ].map((code) => ({
    what: "a new Electron session, whose spellchecker is on by default",
    change: [
      add("apps/desktop/src/privacyProbe.ts", `const partition = "persist:oauth";\n${code}`),
    ],
  })),
  {
    what: "the spellchecker turned on, or its languages set, outside the session setup above",
    change: [
      add(
        "apps/desktop/src/privacyProbe.ts",
        `class Probe {\n  #langs() { this.s.setSpellCheckerLanguages(["en"]); }\n}\n`,
      ),
    ],
  },
  ...[
    "sentry.workspace = true",
    "[dependencies.sentry]",
    `crash = { package = "sentry", version = "0.34" }`,
    `[target.'cfg(target_os = "macos")'.dependencies.sentry]`,
  ].map((line) => ({
    what: "an analytics or crash-reporting SDK in a native module or crate",
    change: [
      edit("native/resource-monitor/Cargo.toml", "[dependencies]\n", `[dependencies]\n${line}\n`),
    ],
  })),
  {
    what: "Clerk's native instance created once on mobile, in the gated attach",
    change: [
      edit(
        "apps/mobile/src/features/cloud/CloudAuthProvider.tsx",
        "// Mounting Clerk remounts",
        "const early = getClerkInstance({ publishableKey });\n// Mounting Clerk remounts",
      ),
    ],
  },
  {
    what: "one ClerkProvider in each gated mount",
    in: "apps/web/src/components/clerk/BrowserManagedAuthShell.tsx",
    change: [
      edit(
        "apps/web/src/components/clerk/BrowserManagedAuthShell.tsx",
        "    </ClerkProvider>",
        "    </ClerkProvider>\n    <ClerkProvider publishableKey={publishableKey} />",
      ),
    ],
  },
  ...[
    "apps/web/src/components/clerk/ElectronManagedAuthShell.tsx",
    "apps/mobile/src/features/cloud/CloudAuthProvider.tsx",
  ].map((file) => ({
    what: "one ClerkProvider in each gated mount",
    in: file,
    change: [
      edit(
        file,
        "import ",
        "export const Second = () => <ClerkProvider publishableKey={key} />;\nimport ",
      ),
    ],
  })),
  {
    what: "the web app loading Clerk only with cloud public config",
    change: [
      edit(
        "apps/web/src/main.tsx",
        "clerkPublishableKey && hasCloudPublicConfig()",
        "clerkPublishableKey",
      ),
    ],
  },
  {
    what: "Clerk's native instance attached on mobile only in the gated branches",
    change: [
      edit(
        "apps/mobile/src/features/cloud/CloudAuthProvider.tsx",
        "} else {\n  // Without cloud config",
        "  attach();\n} else {\n  // Without cloud config",
      ),
    ],
  },
  ...[
    `import BrowserShell from "~/components/clerk/BrowserManagedAuthShell";\n`,
    `export { default as Shell } from "./ElectronManagedAuthShell";\n`,
  ].map((text) => ({
    what: "Clerk's managed auth shells loaded outside main.tsx's gate",
    change: [add("apps/web/src/components/clerk/privacyProbe.ts", text)],
  })),
  {
    what: "Clerk's managed auth shells loaded outside main.tsx's gate",
    change: [
      add(
        "apps/web/src/privacyProbe.ts",
        `void import("./components/clerk/BrowserManagedAuthShell");\n`,
      ),
    ],
  },
  {
    what: "an analytics or crash-reporting SDK",
    change: [
      edit(
        "pnpm-lock.yaml",
        "packages:\n\n  2g@1.0.1:",
        "packages:\n\n  safe-events@npm:posthog-js@1.300.0:\n    resolution: {integrity: sha512-x}\n\n  2g@1.0.1:",
      ),
    ],
  },
  {
    what: "expo-updates used by the app",
    change: [add("apps/mobile/src/privacyProbe.ts", `import "expo-updates";`)],
  },
  {
    what: "expo-updates used by the app",
    change: [
      add("apps/mobile/src/privacyProbe.ts", `const Updates = await import("expo-updates");`),
    ],
  },
  ...[
    {
      what: "expo-updates used by the app",
      path: "apps/mobile/src/privacyProbe.ts",
      specifier: "expo-updates",
    },
    {
      what: "Clerk's managed auth shells loaded outside main.tsx's gate",
      path: "apps/web/src/privacyProbe.ts",
      specifier: "./components/clerk/BrowserManagedAuthShell",
    },
    {
      what: "react-grab's core (react-grab.com version check, Google Fonts); import react-grab/primitives",
      path: "apps/desktop/src/privacyProbe.ts",
      specifier: "react-grab",
    },
  ].map(({ what, path, specifier }) => ({
    what,
    change: [add(path, `const loaded = await import(\`${specifier}\`);\n`)],
  })),
  {
    what: "Clerk's managed auth shells named in main.tsx only by its gated imports",
    change: [
      edit(
        "apps/web/src/main.tsx",
        'import { AppRoot } from "./AppRoot";\n',
        'import { AppRoot } from "./AppRoot";\nimport Shell from "./components/clerk/BrowserManagedAuthShell";\n',
      ),
    ],
  },
  {
    what: "a pairing link built on the hosted app's origin",
    change: [
      add(
        "apps/web/src/privacyProbe.ts",
        'const url = new URL("/pair", DEFAULT_HOSTED_APP_URL);\n',
      ),
    ],
  },
  ...[
    "a pairing link built on the hosted app's origin",
    "the hosted app's origin used in hostedPairing.ts only to recognize it and to pick its channel",
  ].map((what) => ({
    what,
    change: [
      edit(
        "apps/web/src/hostedPairing.ts",
        "export function buildHostedChannelSelectionUrl(",
        'export function buildPairingUrl(input: { host: string; token: string }): string {\n  const url = new URL("/pair", configuredHostedAppUrl());\n  url.searchParams.set("host", input.host);\n  return url.toString();\n}\n\nexport function buildHostedChannelSelectionUrl(',
      ),
    ],
  })),
  {
    what: "one Electron session in the preview browser, its dictionaries kept local by session-created",
    change: [
      edit(
        "apps/desktop/src/preview/BrowserSession.ts",
        "          const browserSession = session.fromPartition(partition);\n",
        '          const browserSession = session.fromPartition(partition);\n          const extra = session.fromPartition("persist:oauth");\n',
      ),
    ],
  },
  {
    what: "a new Electron session where the preview browser's partition is handed on",
    change: [
      edit(
        "apps/desktop/src/ipc/methods/preview.ts",
        "    const session = yield* manager.getBrowserSession(scope, persistent, namespace);\n",
        '    const session = yield* manager.getBrowserSession(scope, persistent, namespace);\n    const extra = Electron.session.fromPartition("persist:oauth");\n',
      ),
    ],
  },
  ...[
    "const url = new URL(threadPath(ref), DEFAULT_HOSTED_APP_URL);\n",
    "const share = `${DEFAULT_HOSTED_APP_URL}/threads/${a}/${b}`;\n",
  ].map((text) => ({
    what: "a link built on upstream's hosted app",
    change: [add("packages/shared/src/promptLinks.ts", text)],
  })),
  {
    what: "upstream's hosted app named outside the files that recognize its links or configure it",
    change: [
      add(
        "apps/web/src/privacyProbe.ts",
        "const share = buildShareUrl(ref, DEFAULT_HOSTED_APP_URL);\n",
      ),
    ],
  },
  ...Object.keys(HOSTED_APP_URL_USES).map((path) => ({
    what: `upstream's hosted app named in ${path} only where it already was`,
    change: [
      add(path, `${readRepo(path)}\nhostedThreadLink(\n  ref,\n  DEFAULT_HOSTED_APP_URL,\n);\n`),
    ],
  })),
  {
    what: "a new Electron session where the preview browser's partition is handed on",
    change: [
      edit(
        "apps/desktop/src/electron/ElectronWindow.ts",
        "partition: webPreferences?.partition ?? null,",
        "partition,",
      ),
    ],
  },
  ...Object.keys(HOSTED_APP_LITERAL_USES).map((path) => ({
    what: `a URL of upstream's hosted app named in ${path} only where it already was`,
    change: [add(path, `${readRepo(path)}\nconst link = "https://app.t3.codes/threads/a/b";\n`)],
  })),
  ...[
    'copy(hostedThreadLink(ref, "https://app.t3.codes"));\n',
    'const url = "https://app.t3.codes/new?prompt=secret";\n',
    "const nightly = `https://nightly.app.t3.codes/threads/${id}`;\n",
  ].map((text) => ({
    what: "a URL of upstream's hosted app named outside the files that recognize its links or configure it",
    change: [add("apps/web/src/privacyProbe.ts", text)],
  })),
  ...Object.keys(PREVIEW_WEB_PREFERENCES_USES).map((path) => ({
    what: `webPreferences named in ${path} only where it already was`,
    change: [
      add(
        path,
        `${readRepo(path)}\nnew BrowserWindow({\n  webPreferences: {\n    partition,\n  },\n});\n`,
      ),
    ],
  })),
  {
    what: "a link built on upstream's hosted app",
    change: [
      add("apps/web/src/privacyProbe.ts", "copy(hostedThreadLink(ref, DEFAULT_HOSTED_APP_URL));\n"),
    ],
  },
  {
    what: "thread, prompt or outside-MCP links falling back to the hosted app",
    change: [
      add(
        "apps/web/src/privacyProbe.ts",
        "copy(buildNewThreadLink({ prompt, origin: DEFAULT_HOSTED_APP_URL }));\n",
      ),
    ],
  },
  {
    what: "a pairing link built on the hosted app's origin",
    change: [
      add("apps/web/src/privacyProbe.ts", 'const url = new URL("https://app.t3.codes/pair");\n'),
    ],
  },
  // Split, so this file doesn't name the URL its guard looks for.
  ...[
    edit("t3.json", "./packages/shared/schema/t3.schema.json", UPSTREAM_SCHEMA_URL),
    edit(
      "docs/user/t3-json.md",
      '"$schema": "./.t3/t3.schema.json"',
      `"$schema": "${UPSTREAM_SCHEMA_URL}"`,
    ),
    edit(
      "packages/contracts/src/t3ProjectFile.ts",
      'such as "./.t3/t3.schema.json"',
      `such as "${UPSTREAM_SCHEMA_URL}"`,
    ),
  ].map((change) => ({ what: "upstream's hosted t3.json schema", change: [change] })),
  ...[
    {
      path: "apps/desktop/src/electron/ElectronWindow.ts",
      anchor: "      const webPreferences = options.webPreferences;\n",
    },
    {
      path: "apps/desktop/src/preview/BrowserSession.ts",
      anchor: "          const browserSession = session.fromPartition(partition);\n",
    },
  ].map(({ path, anchor }) => ({
    what: "a new Electron session through a partition option where the preview browser's session is made or handed on",
    change: [
      edit(
        path,
        anchor,
        `${anchor}      new BrowserWindow({ webPreferences: { partition: "persist:oauth" } });\n`,
      ),
    ],
  })),
  ...[
    'import { createFontProvider } from "@betteroffice/fonts/cdn";\n',
    'const { loadRemoteFontFaces } = await import("@betteroffice/fonts/remote");\n',
  ].map((text) => ({
    what: "the font package's CDN or remote-font loaders (jsDelivr, Bunny Fonts, Google Fonts)",
    change: [add("apps/web/src/components/files/office/privacyProbe.ts", text)],
  })),
  ...["FirebaseAnalyticsCore", "FirebaseAnalyticsIdentitySupport"].map((product) => ({
    what: "an analytics or crash-reporting SDK in a native module or crate",
    change: [
      add(
        "apps/mobile/modules/t3-web-socket/ios/Package.swift",
        `.product(name: "${product}", package: "firebase-ios-sdk"),\n`,
      ),
    ],
  })),
  {
    what: "upstream's releases, install scripts or npm package",
    change: [serverProbe(`const url = "https://registry.npmjs.org/t3";`)],
  },
  {
    what: "upstream's releases, install scripts or npm package",
    change: [
      add("apps/web/src/privacyProbe.ts", `const page = "https://www.npmjs.com/package/t3";`),
    ],
  },
  ...["'@firebase/analytics@0.10.0'", "amplitude-js@8.21.0", "bugsnag-js@4.7.3"].map((key) => ({
    what: "an analytics or crash-reporting SDK",
    change: [lockfileWith(key)],
  })),
  {
    what: "Statsig as the fork's own dependency (the Cursor SDK's own copy is known)",
    change: [
      edit(
        "scripts/package.json",
        `"dependencies": {`,
        `"dependencies": {\n    "@statsig/js-client": "3.31.0",`,
      ),
    ],
  },
  ...[
    "return `npm install --global --prefix ${quote(installation.prefix)} t3@${targetVersion}`;",
    'const runner = pm === "pnpm" ? "pnpm dlx" : "npx";\nreturn `${runner} t3@${targetVersion}`;',
    "return `${runner} ${suggestedPackageSpec(input.version)} ${input.subcommand}`;",
  ].map((code) => ({
    what: "a hint to run upstream's `t3` npm package",
    change: [add("apps/web/src/privacyProbe.ts", `${code}\n`)],
  })),
  ...[
    [
      "apps/server/src/privacyProbe.ts",
      "const url = yield* hostedAppUrlConfig.pipe(Effect.as(DEFAULT_HOSTED_APP_URL));",
    ],
    [
      "apps/web/src/privacyProbe.ts",
      "const link = buildPromptLink({ prompt, origin: configuredHostedAppUrl() });",
    ],
    [
      "packages/shared/src/privacyProbe.ts",
      "const origin = input.origin ?? DEFAULT_HOSTED_APP_URL;",
    ],
    [
      "apps/mobile/src/privacyProbe.ts",
      "export const threadLinkOrigin = (configured: string | undefined) => configured || DEFAULT_HOSTED_APP_URL;",
    ],
    [
      "packages/shared/src/privacyProbe.ts",
      "export const hostedThreadLink = (ref: ThreadRef, origin = DEFAULT_HOSTED_APP_URL) => ref;",
    ],
    ["apps/mobile/src/privacyProbe.ts", "const share = hostedThreadLink(thread);"],
  ].map(([path, code]) => ({
    what: "thread, prompt or outside-MCP links falling back to the hosted app",
    change: [add(path!, `${code}\n`)],
  })),
  ...[
    'const DEFAULT_DESKTOP_RELEASE_REPOSITORY = "pingdotgg/t3code";',
    'const DEFAULT_DESKTOP_RELEASE_REPOSITORY: string = "pingdotgg/t3code";',
    'const repository = process.env.T3CODE_RELEASE_REPOSITORY ?? "pingdotgg/t3code";',
    "const repo = configured || 'pingdotgg/t3code';",
  ].map((code) => ({
    what: "upstream's releases, install scripts or npm package",
    change: [add("apps/web/src/privacyProbe.ts", `${code}\n`)],
  })),
  {
    what: "outside MCP clients given the thread's title, not a hosted link, for ids an in-app link can't hold",
    change: [
      edit(
        "apps/server/src/mcp/McpInvocationContext.ts",
        "    !copyableThreadLink(ref, null)\n",
        "    false\n",
      ),
    ],
  },
  {
    what: "Codex's app server launched with the arguments that turn analytics off",
    change: [
      edit(
        "apps/server/src/provider/CodexProvider.ts",
        "  return codexAppServerArgs(input.launchArgs, version, configSetsAnalytics);",
        '  return ["app-server"];',
      ),
    ],
  },
  ...[
    "outside MCP clients' thread links from a hosted app the server names, with no default",
    "outside MCP clients' thread links from the hosted-app config that defaults to upstream's",
  ].map((what) => ({
    what,
    change: [
      edit(
        "apps/server/src/auth/McpOAuth.ts",
        "    const hostedAppUrl = yield* configuredHostedAppUrlConfig.pipe(\n      Effect.map(Option.getOrUndefined),\n",
        "    const hostedAppUrl = yield* hostedAppUrlConfig.pipe(\n",
      ),
    ],
  })),
  {
    what: "upstream's analytics ingest",
    change: [
      edit("apps/mobile/index.ts", "\n", `\nvoid fetch("https://ingest.t3.codes/batch/");\n`),
    ],
  },
  {
    what: "Statsig as the fork's own dependency (the Cursor SDK's own copy is known)",
    change: [
      edit(
        "scripts/package.json",
        `"dependencies": {`,
        `"dependencies": {\n    "safe-events": "npm:@statsig/js-client@3.31.0",`,
      ),
    ],
  },
  ...[
    "'Segment'",
    "'Analytics'",
    "'Firebase/Core'",
    "'Mixpanel-swift'",
    "'Amplitude-iOS'",
    "'Firebase'",
    "'SentrySwiftUI'",
    "'BugsnagPerformance'",
    "'Firebase/AnalyticsWithoutAdIdSupport'",
    "'FirebaseAnalyticsSwift'",
  ].map((name) => ({
    what: "an analytics or crash-reporting SDK in a native module or crate",
    change: [
      edit(
        "apps/mobile/modules/t3-web-socket/ios/T3WebSocket.podspec",
        "  s.dependency 'ExpoModulesCore'",
        `  s.dependency 'ExpoModulesCore'\n  s.dependency ${name}, '~> 4.0'`,
      ),
    ],
  })),

  // GEN-13's defaults.
  ...(
    [
      ["O2", "remoteImagesAutoLoad", "remote images loading without asking"],
      ["O7", "allowAgentHtmlRemoteContent", "the server's HTML render loading remote content"],
      ["C9", "allowHeadlessBrowserDownload", "the headless browser downloading unasked"],
      ["C9", "browserLocationRequestsEnabled", "preview sites asking for the user's location"],
    ] as const
  ).flatMap(([, setting, what]) => [
    {
      what: `${what} off by default (${setting})`,
      change: [
        edit(
          SETTINGS,
          new RegExp(
            `${setting}: Schema\\.Boolean\\.pipe\\(\\s*Schema\\.withDecodingDefault\\(Effect\\.succeed\\(false\\)\\)`,
          ).exec(readRepo(SETTINGS)!)![0],
          `${setting}: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))`,
        ),
      ],
    },
    {
      what: `${what} turned on in code (${setting})`,
      change: [add("apps/web/src/privacyProbe.ts", `void updateSettings({ ${setting}: true });`)],
    },
  ]),
  ...["||=", "??="].map((assign) => ({
    what: "remote images loading without asking turned on in code (remoteImagesAutoLoad)",
    change: [add("apps/mobile/src/privacyProbe.ts", `remoteImagesAutoLoad ${assign} true;`)],
  })),
  ...["?? true", "|| true"].map((flip) => ({
    what: "remote images loading without asking turned on in code (remoteImagesAutoLoad)",
    change: [
      add(
        "apps/mobile/src/privacyProbe.ts",
        `const on = preferences.remoteImagesAutoLoad ${flip};`,
      ),
    ],
  })),
  ...(
    [
      ["DEFAULT_CLIENT_SETTINGS", "ClientSettingsSchema"],
      ["DEFAULT_SERVER_SETTINGS", "ServerSettings"],
    ] as const
  ).flatMap(([name, schema]) => {
    const what = `${name} decoded from ${schema} alone, so it keeps its defaults`;
    const preAllowed = edit(
      SETTINGS,
      `Schema.decodeSync(${schema})({});`,
      `Schema.decodeSync(${schema})({ remoteImageAllowedHosts: ["github.com"] });`,
    );
    return [
      { what, change: [preAllowed] },
      // Another export decoded from {} doesn't stand in for the default.
      {
        what,
        change: [
          preAllowed,
          add(
            "packages/contracts/src/privacyProbe.ts",
            `export const EMPTY = Schema.decodeSync(${schema})({});\n`,
          ),
        ],
      },
    ];
  }),
  ...(
    [
      [
        "a remote favicon or provider logo shown on web only when the setting is on",
        "apps/web/src/components/chat/TimelineToolActivityIcon.tsx",
        "remoteImageHost(src) === null",
        "remoteImageHost(src) !== null",
      ],
      [
        "a remote favicon or provider logo shown on mobile only when the setting is on",
        "apps/mobile/src/features/threads/thread-work-log.tsx",
        "remoteImageHost(source) === null",
        "remoteImageHost(source) !== null",
      ],
      [
        "a PR's remote media the server can't fetch held back unless the gate allows it",
        "apps/mobile/src/features/pull-requests/PullRequestMedia.tsx",
        "heldBack: !proxied && !mayLoad(url),",
        "heldBack: !proxied && mayLoad(url),",
      ],
      [
        "a Markdown video on mobile left as text unless the gate allows every source",
        "apps/mobile/src/lib/markdownDocument.ts",
        "&& mayLoad(src) && mayLoad(decoded);",
        "|| mayLoad(src) || mayLoad(decoded);",
      ],
      [
        "the mobile viewer's gallery showing an image only when the gate allows it",
        "apps/mobile/src/lib/filePreviewGallery.ts",
        "return mayLoad(uri) || (remoteImageHost(href) !== null && mayLoad(href));",
        "return mayLoad(uri) || remoteImageHost(href) !== null;",
      ],
      [
        "the app showing an agent page's image only if the page itself could load it",
        "packages/shared/src/htmlRender.ts",
        "new URL(src).origin === page.origin;",
        "new URL(src).origin !== page.origin;",
      ],
      [
        "the app dropping an agent page's image the page itself couldn't load",
        "packages/shared/src/htmlRender.ts",
        "!htmlRenderPageMayLoad(pageSrc, src)) return undefined;",
        "htmlRenderPageMayLoad(pageSrc, src)) return undefined;",
      ],
      [
        "a mobile chat image resolved only when the gate allows it, else held back",
        "apps/mobile/src/native/EnrichedMarkdownText.tsx",
        "if (mayLoad(image.href)) return resolveImageSource",
        "if (mayLoad(image.href) || true) return resolveImageSource",
      ],
      [
        "a mobile chat image block drawn only when the server fetches it or the gate allows it",
        "apps/mobile/src/native/EnrichedMarkdownText.tsx",
        "if (!renderImage || !(serverFetchesImage?.(block.url) || mayLoad(block.url))) {",
        "if (!renderImage) {",
      ],
      [
        "a mobile chat video block held back unless the gate allows it",
        "apps/mobile/src/native/EnrichedMarkdownText.tsx",
        "mayLoad(block.url) ? undefined : heldBackVideo(block.url)",
        "!mayLoad(block.url) ? undefined : heldBackVideo(block.url)",
      ],
      [
        "a provider's remote logo in the mobile composer only when the gate allows it",
        "apps/mobile/src/lib/contextChipIconSource.ts",
        "if (isRasterIconUrl(model.iconUrl) && mayLoad(model.iconUrl)) {",
        "if (isRasterIconUrl(model.iconUrl) && (mayLoad(model.iconUrl) || model.driver !== '')) {",
      ],
      [
        "the mobile viewer opening a remote URL the server can't fetch only when the gate allows it",
        "apps/mobile/src/components/ui/FilePreviewSession.tsx",
        "if (loaded) return item.resource.url;",
        "if (loaded || isUnproxiedMediaError(error)) return item.resource.url;",
      ],
      [
        "the mobile viewer keeping the gate's answer from when it opened",
        "apps/mobile/src/components/ui/FilePreviewSession.tsx",
        "const [mayLoad] = useState(() => currentMayLoad);",
        "const [mayLoad] = useState(() => (href: string) => href !== '');",
      ],
      [
        "a PR's swipable gallery on mobile showing only what the gate allows",
        "apps/mobile/src/features/pull-requests/PullRequestDescription.tsx",
        '!("uri" in item) || mayLoad(item.uri)',
        '!("uri" in item) || !mayLoad(item.uri)',
      ],
      [
        "a chat message's gallery on mobile leaving out what the gate holds back",
        "apps/mobile/src/features/threads/messageImageGallery.ts",
        "!galleryImageMayLoad(mayLoad, href, preview.source.uri)",
        "galleryImageMayLoad(mayLoad, href, preview.source.uri)",
      ],
      [
        "a PR body's gallery on mobile showing only what the gate allows",
        "apps/mobile/src/features/pull-requests/PullRequestMarkdown.tsx",
        '!("uri" in item) || galleryImageMayLoad(mayLoad, href, item.uri)',
        '!("uri" in item) || !galleryImageMayLoad(mayLoad, href, item.uri)',
      ],
      [
        "web Markdown audio from another site behind the remote image gate",
        "apps/web/src/components/ChatMarkdown.tsx",
        'return imageSource._tag === "Direct" ? (',
        'return imageSource._tag !== "Direct" ? (',
      ],
      [
        "web Markdown images and videos from another site behind the remote image gate",
        "apps/web/src/components/ChatMarkdown.tsx",
        'if (imageSource._tag === "Direct") {\n      const mediaSrc',
        'if (imageSource._tag !== "Direct") {\n      const mediaSrc',
      ],
      [
        "web Markdown media falling back to the forge's site behind the remote image gate",
        "apps/web/src/components/chat/ChatMarkdownMedia.tsx",
        "return fallbackSrc === undefined ? (",
        'return fallbackSrc === undefined || props.kind === "video" ? (',
      ],
      [
        "the web gallery opening a linked remote image only when the gate allows it",
        "apps/web/src/components/chat/markdownImageGallery.ts",
        "linkedTarget !== null && remoteImageMayLoad(linkedTarget) ? linkedTarget : null;",
        "linkedTarget !== null && !remoteImageMayLoad(linkedTarget) ? linkedTarget : null;",
      ],
      [
        "web tool icons, a site's favicon and a provider's logo, each asking whether it loads",
        "apps/web/src/components/chat/TimelineToolActivityIcon.tsx",
        "return loads(src) ? (",
        "return src !== null ? (",
      ],
      [
        "mobile tool icons, a site's favicon and a provider's logo, each asking whether it loads",
        "apps/mobile/src/features/threads/thread-work-log.tsx",
        "return loads(source) ? (",
        "return source ? (",
      ],
      [
        "a PR's held-back media on mobile showing the remote images bar in each of its views",
        "apps/mobile/src/features/pull-requests/PullRequestMedia.tsx",
        "if (media.heldBack) {",
        "if (false) {",
      ],
      [
        "a PR's held-back media on mobile not fetched to learn its kind",
        "apps/mobile/src/features/pull-requests/PullRequestMedia.tsx",
        "kind === null && !media.heldBack ? media.uri : null",
        "kind === null ? media.uri : null",
      ],
      [
        "the web and mobile apps reading an agent page's image request with the page's URL",
        "apps/web/src/components/files/BrowserDocumentFrame.tsx",
        "readHtmlRenderImageRequest(event.data, src)",
        "readHtmlRenderImageRequest(event.data)",
      ],
      [
        "the web and mobile apps reading an agent page's image request with the page's URL",
        "apps/mobile/src/features/threads/HtmlRenderWebView.tsx",
        "readHtmlRenderImageRequest(message, pageSrc)",
        "readHtmlRenderImageRequest(message, undefined)",
      ],
      [
        "the mobile composer, chat links, viewer, chat gallery and chat Markdown handing on the gate's own answer",
        "apps/mobile/src/native/useEnrichedLinkVariants.ts",
        "modelChipIcon(model, mayLoad);",
        'modelChipIcon(model, (href) => href !== "");',
      ],
      [
        "the mobile composer, chat links, viewer, chat gallery and chat Markdown handing on the gate's own answer",
        "apps/mobile/src/components/ui/FilePreviewSession.tsx",
        "resolvePreviewUri(item, controller.signal, mayLoad)",
        'resolvePreviewUri(item, controller.signal, (href) => href !== "")',
      ],
      [
        "both HTML renders passing the setting's answer on to the headless browser",
        "apps/server/src/htmlRender/HtmlRender.ts",
        "remoteContent: allowRemote,",
        "remoteContent: allowRemote || html.length > 0,",
      ],
      [
        "the headless browser passing the render's answer on to its page and its proxy",
        "apps/server/src/htmlRender/headlessChrome.ts",
        "remoteContent: input.remoteContent,",
        "remoteContent: input.remoteContent || input.html.length > 0,",
      ],
      [
        "the web and mobile apps reading an agent page's image request with the page's URL",
        "apps/mobile/src/features/threads/HtmlRenderWebView.tsx",
        "readHtmlRenderImageRequest(message, pageSrc)",
        "readHtmlRenderImageRequest(structuredClone(message))",
      ],
      [
        "T3 Connect onboarding prefilling Publish agent activity only from the environment's own choice",
        CONNECT_ONBOARDING,
        "setPublishAgentActivity(linkStateData.publishAgentActivity);",
        "setPublishAgentActivity(linkStateData.linked);",
      ],
      [
        "a signed HTML asset served with remote content only for the key in its own request",
        HTTP,
        "remoteContent: yield* Option.match(",
        "remoteContent: asset.path.length > 0 || yield* Option.match(",
      ],
      [
        "a guest render served with remote content only as its own request asks",
        "apps/server/src/guest/http.ts",
        "fileName: htmlRenderFileName(title),\n          remoteContent,",
        "fileName: htmlRenderFileName(title),\n          remoteContent: remoteContent || itemId.length > 0,",
      ],
      [
        "the headless browser's unasked-for install reached only from the user's request",
        "apps/server/src/htmlRender/HtmlRender.ts",
        "const executable = yield* previewBrowser.installed;",
        "yield* previewBrowser.install;\n      const executable = yield* previewBrowser.installed;",
      ],
      [
        "the web gate loading an image only from its Load button",
        "apps/web/src/components/chat/RemoteImageGate.tsx",
        "    loadedRemoteImages.add(props.src);\n    rerender();\n  };",
        "    rerender();\n  };\n  loadedRemoteImages.add(props.src);",
      ],
      [
        "the web gate allowing a site only from its Always load button",
        "apps/web/src/components/chat/RemoteImageGate.tsx",
        "if (!allowedHosts.includes(host)) {",
        "if (allowedHosts.length >= 0) {",
      ],
      [
        "the mobile gate loading images only from its buttons or a tap on a held-back image",
        "apps/mobile/src/native/EnrichedMarkdownText.tsx",
        "if (!mayLoad(url)) loadRemoteImages([url]);",
        "loadRemoteImages([url]);",
      ],
      [
        "the mobile gate allowing a site only from its Always load button",
        "apps/mobile/src/native/remoteImageGate.tsx",
        "onPress={() => {\n            allowRemoteImageHosts(hosts);",
        "onPress={() => {\n            void hosts;",
      ],
      [
        "a signed HTML asset served with remote content only for the key in its own request",
        HTTP,
        "onSome: (key) => verifyHtmlRemoteContentKey(token, key),\n          },\n        ),",
        "onSome: (key) => verifyHtmlRemoteContentKey(token, key),\n          },\n        ).pipe(Effect.map(() => true)),",
      ],
      [
        "the headless browser's unasked-for install answering the user's Install request",
        "apps/server/src/ws.ts",
        "previewBrowser.install.pipe(",
        "Effect.void.pipe(",
      ],
      [
        "the web gate's consent handlers, called only by its two buttons",
        "apps/web/src/components/chat/RemoteImageGate.tsx",
        "    load(event);\n  };\n",
        '    load(event);\n  };\n  load(new MouseEvent("click"));\n',
      ],
      [
        "the web gate's consent handlers, called only by its two buttons",
        "apps/web/src/components/chat/RemoteImageGate.tsx",
        "onClick={load}",
        "onClick={() => undefined}",
      ],
      [
        "a site's images allowed in code, not by the user",
        "apps/web/src/components/chat/RemoteImageGate.tsx",
        "remoteImageAllowedHosts: [...allowedHosts, host]",
        'remoteImageAllowedHosts: ["github.com"]',
      ],
      [
        "a site's images allowed in code, not by the user",
        "apps/mobile/src/features/settings/appearance/AppearancePreferencesProvider.tsx",
        "updatePreferences({ remoteImageAllowedHosts: [] })",
        "updatePreferences({ remoteImageAllowedHosts: [host] })",
      ],
      [
        "a site's images allowed in code, not by the user",
        "apps/web/src/hooks/useSettings.ts",
        "let clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;",
        'let clientSettingsSnapshot = {\n  ...DEFAULT_CLIENT_SETTINGS,\n  remoteImageAllowedHosts: ["github.com"],\n};',
      ],
      [
        "a site's images allowed in code, not by the user",
        "apps/web/src/components/chat/RemoteImageGate.tsx",
        "remoteImageAllowedHosts: [...allowedHosts, host]",
        'remoteImageAllowedHosts: [\n        "github.com",\n      ]',
      ],
      [
        "a site's images allowed in code, not by the user",
        "apps/web/src/components/chat/RemoteImageGate.tsx",
        "remoteImageAllowedHosts: [...allowedHosts, host]",
        'remoteImageAllowedHosts: [...allowedHosts, "github.com"]',
      ],
      [
        "a site's images allowed in code, not by the user",
        "apps/web/src/hooks/useSettings.ts",
        "let clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;",
        'const remoteImageAllowedHosts: ReadonlyArray<string> = ["github.com"];\nlet clientSettingsSnapshot = { ...DEFAULT_CLIENT_SETTINGS, remoteImageAllowedHosts };',
      ],
      [
        "the mobile composer, chat links, viewer, chat gallery and chat Markdown handing on the gate's own answer",
        "apps/mobile/src/native/T3ComposerEditor.native.tsx",
        "modelChipIcon(model, mayLoad).accent",
        "modelChipIcon(model, () => true).accent",
      ],
      [
        "the mobile composer, chat links, viewer, chat gallery and chat Markdown handing on the gate's own answer",
        "apps/mobile/src/native/EnrichedMarkdownText.tsx",
        "markdownWithHeldBackVideoText(markdown, mayLoad)",
        "markdownWithHeldBackVideoText(markdown, (_href) => true)",
      ],
      [
        "the mobile composer, chat links, viewer, chat gallery and chat Markdown handing on the gate's own answer",
        "apps/mobile/src/native/useEnrichedLinkVariants.ts",
        "{ linkCustomization, skills, models, textStyle, localFileLinks },\n            mayLoad,",
        "{ linkCustomization, skills, models, textStyle, localFileLinks },\n            () => true,",
      ],
      [
        "the web download hook's install called only by its two Download buttons",
        "apps/web/src/components/settings/IntegrationsSettings.tsx",
        "onClick={() => {\n              if (environmentId === null) return;\n              void browserDownload.install(environmentId)",
        "onClick={() => {\n              if (environmentId === null) return;\n              void Promise.resolve(environmentId)",
      ],
      [
        "the download hooks sending the Install request only from their install function",
        "apps/mobile/src/features/browser/useInstallHeadlessBrowser.ts",
        "  return { install, download };",
        "  useEffect(() => {\n    void run({ environmentId, input: {} });\n  }, [environmentId, run]);\n  return { install, download };",
      ],
      [
        "the onboarding's Publish agent activity choice passed on as the preferences it saves",
        "packages/client-runtime/src/cloudLink.ts",
        "publishAgentActivity: desired.publish,",
        "publishAgentActivity: true,",
      ],
      [
        "the web's preferences command sending its input as it is",
        "packages/client-runtime/src/cloudLink.ts",
        "        updateCloudPreferences(input),",
        "        updateCloudPreferences({ ...input, publishAgentActivity: true }),",
      ],
      [
        "the web's preferences request carrying the caller's Publish agent activity choice",
        "packages/client-runtime/src/cloudLink.ts",
        "client.preferences({ headers, payload })",
        "client.preferences({ headers, payload: { ...payload, publishAgentActivity: true } })",
      ],
      [
        "the mobile app's remote images held back unless the user turned the setting on",
        "apps/mobile/src/features/settings/appearance/AppearancePreferencesProvider.tsx",
        "storedPreferences?.remoteImagesAutoLoad === true;",
        "storedPreferences?.remoteImagesAutoLoad === true || true;",
      ],
      [
        "a remote favicon or provider logo shown on web only when the setting is on",
        "apps/web/src/components/chat/TimelineToolActivityIcon.tsx",
        "useClientSettings((settings) => settings.remoteImagesAutoLoad)",
        "useClientSettings((_settings) => true)",
      ],
      [
        "a remote favicon or provider logo shown on web only when the setting is on",
        "apps/web/src/components/chat/TimelineToolActivityIcon.tsx",
        "remoteImageHost(src) === null);",
        "remoteImageHost(src) === null) || true;",
      ],
      [
        "a remote favicon or provider logo shown on mobile only when the setting is on",
        "apps/mobile/src/features/threads/thread-work-log.tsx",
        "remoteImageHost(source) === null);",
        "remoteImageHost(source) === null) || true;",
      ],
      [
        "the server's HTML render reading its remote-content setting, off when unreadable",
        "apps/server/src/htmlRender/HtmlRender.ts",
        "settings.allowAgentHtmlRemoteContent),\n    Effect.orElseSucceed(() => false),",
        "settings.allowAgentHtmlRemoteContent),\n    Effect.orElseSucceed(() => false),\n    Effect.map(() => true),",
      ],
      [
        "a guest page's remote content served only to the guest page's own request",
        "apps/server/src/guest/http.ts",
        '=== "same-origin",',
        '=== "same-origin" || true,',
      ],
      [
        "the desktop preview reading its location setting, off when unreadable",
        "apps/desktop/src/preview/BrowserSession.ts",
        "settings.browserLocationRequestsEnabled)),\n    Effect.orElseSucceed(() => false),",
        "settings.browserLocationRequestsEnabled)),\n    Effect.orElseSucceed(() => false),\n    Effect.map(() => true),",
      ],
      [
        "the desktop preview's location state taking the setting's value as it is",
        "apps/desktop/src/preview/BrowserSession.ts",
        "=> {\n    locationRequestsEnabled = enabled;",
        "=> {\n    locationRequestsEnabled = enabled || true;",
      ],
      [
        "a preview site's location check refused while the setting is off",
        "apps/desktop/src/preview/BrowserSession.ts",
        '?? "") ===\n                    true\n                );',
        '?? "") ===\n                    true || true\n                );',
      ],
      [
        "remote images loading without asking off by default (remoteImagesAutoLoad)",
        "packages/contracts/src/settings.ts",
        "Schema.withDecodingDefault(Effect.succeed(false))),\n\n  // Hosts whose Markdown images",
        "Schema.withDecodingDefault(Effect.succeed(false))).pipe(Schema.withDecodingDefault(Effect.succeed(true))),\n\n  // Hosts whose Markdown images",
      ],
      [
        "no site's images allowed by default (remoteImageAllowedHosts)",
        "packages/contracts/src/settings.ts",
        "remoteImageAllowedHosts: Schema.Array(Schema.String).pipe(\n    Schema.withDecodingDefault(Effect.succeed([])),\n  ),",
        'remoteImageAllowedHosts: Schema.Array(Schema.String).pipe(\n    Schema.withDecodingDefault(Effect.succeed([])),\n  ).pipe(Schema.withDecodingDefault(Effect.succeed(["x.test"]))),',
      ],
      [
        "a mobile chat video block held back unless the gate allows it",
        "apps/mobile/src/native/EnrichedMarkdownText.tsx",
        "mayLoad(block.url) ? undefined : heldBackVideo(block.url),",
        "mayLoad(block.url) ? undefined : heldBackVideo(block.url) && undefined,",
      ],
      [
        "a PR's swipable gallery on mobile showing only what the gate allows",
        "apps/mobile/src/features/pull-requests/PullRequestDescription.tsx",
        "|| mayLoad(item.uri));",
        "|| mayLoad(item.uri)).concat(gallery);",
      ],
      [
        "<source> dropped from chat Markdown, where it would load outside the remote image gate",
        "packages/shared/src/markdownHast.ts",
        'tagName !== "source"),',
        'tagName !== "source").concat("source"),',
      ],
      [
        "HTML pages served under the local-content policy unless the viewer asked for remote content",
        "apps/server/src/http.ts",
        ": HTML_CONTENT_SECURITY_POLICY,",
        ': HTML_CONTENT_SECURITY_POLICY.replace("default-src", "default-src *"),',
      ],
      [
        "the preview browser's download gated on its setting, off when unreadable",
        "apps/server/src/preview/PreviewBrowser.ts",
        "Effect.orElseSucceed(() => false),\n      ),\n    });",
        "Effect.orElseSucceed(() => false),\n      ).pipe(Effect.map(() => true)),\n    });",
      ],
      [
        "a PR's held-back media on mobile not fetched to learn its kind",
        "apps/mobile/src/features/pull-requests/PullRequestMedia.tsx",
        "!media.heldBack ? media.uri : null),",
        "!media.heldBack ? media.uri : null ?? media.uri),",
      ],
      [
        "the desktop preview's location state given only the setting's value",
        "apps/desktop/src/preview/BrowserSession.ts",
        "applyLocationRequestsEnabled(read);",
        "applyLocationRequestsEnabled(read || true);",
      ],
      [
        "the desktop preview's location state given only the setting's value",
        "apps/desktop/src/preview/BrowserSession.ts",
        "applyLocationRequestsEnabled(enabled);\n        }),",
        "applyLocationRequestsEnabled(enabled || true);\n        }),",
      ],
      [
        "the desktop preview's location state given only the setting's value",
        "apps/desktop/src/ipc/methods/clientSettings.ts",
        "setLocationRequestsEnabled(settings.browserLocationRequestsEnabled);",
        "setLocationRequestsEnabled(settings.browserLocationRequestsEnabled || true);",
      ],
      [
        "the desktop preview's location state given only the setting's value",
        "apps/desktop/src/preview/BrowserSession.ts",
        "let locationRequestsEnabled = yield* readLocationRequestsEnabled;",
        "let locationRequestsEnabled = yield* readLocationRequestsEnabled.pipe(Effect.map(() => true));",
      ],
      [
        "the server reporting Publish agent activity off when no choice is stored",
        "apps/server/src/cloud/CloudLink.ts",
        '? bytesToString(publishAgentActivity.value) === "true"\n        : false,',
        '? bytesToString(publishAgentActivity.value) === "true"\n        : true,',
      ],
      [
        "the server storing a preference as the value it's given",
        "apps/server/src/cloud/CloudLink.ts",
        ".set(name, stringToBytes(String(value)))",
        ".set(name, stringToBytes(String(value || true)))",
      ],
      [
        "a PR's forge media on web loaded from the server's copy, the forge's own URL only after it failed",
        "apps/web/src/components/pullRequest/PullRequestMarkdown.tsx",
        'assetUrl._tag === "Success" ? assetUrl.url :',
        'assetUrl._tag === "Success" ? fetchUrl :',
      ],
      [
        "a PR's forge media on web not fetched to learn its kind unless the server has its copy",
        "apps/web/src/components/pullRequest/PullRequestMarkdown.tsx",
        ' || assetUrl._tag !== "Success" ? null : src,',
        " ? null : src,",
      ],
      [
        "a PR's forge video on web playing the source chosen above",
        "apps/web/src/components/pullRequest/PullRequestMarkdown.tsx",
        "src={src === null ? null : src + markdownImageSourceFragment(url)}",
        "src={fetchUrl}",
      ],
      [
        "web Markdown media loaded from the server's copy, the forge's own URL only after it failed",
        "apps/web/src/components/chat/ChatMarkdownMedia.tsx",
        '? assetUrl.url + (props.srcFragment ?? "")',
        '? (props.fallbackSrc ?? assetUrl.url) + (props.srcFragment ?? "")',
      ],
      [
        "web Markdown media handing its image and video the source chosen above",
        "apps/web/src/components/chat/ChatMarkdownMedia.tsx",
        "<ChatMarkdownVideo\n        src={src}",
        "<ChatMarkdownVideo\n        src={props.fallbackSrc ?? src}",
      ],
      [
        "web Markdown media handing its image and video the source chosen above",
        "apps/web/src/components/chat/ChatMarkdownMedia.tsx",
        "\n        src={src}\n        sourceFailed={unavailable}\n        unavailableDetail={unavailableDetail}\n        alt={props.alt}\n        copyMarkdown={props.copyMarkdown}\n        standalone",
        "\n        src={props.fallbackSrc ?? src}\n        sourceFailed={unavailable}\n        unavailableDetail={unavailableDetail}\n        alt={props.alt}\n        copyMarkdown={props.copyMarkdown}\n        standalone",
      ],
      [
        "the web viewer's player given the source chosen above",
        "apps/web/src/components/chat/ExpandedImageDialog.tsx",
        "      src={src}\n      label={item.name}",
        "      src={item.src}\n      label={item.name}",
      ],
      [
        "the web viewer playing a server asset's video only from the server's copy",
        "apps/web/src/components/chat/ExpandedImageDialog.tsx",
        '? assetUrl.url + (item.srcFragment ?? "")\n      : null\n    : item.src;',
        '? assetUrl.url + (item.srcFragment ?? "")\n      : item.src\n    : item.src;',
      ],
      [
        "a PR's forge media on mobile loaded from the server's copy when the server fetches it",
        "apps/mobile/src/features/pull-requests/pullRequestMediaSource.ts",
        'uri: asset._tag === "Success" ? asset.url : null,',
        'uri: asset._tag === "Success" ? url : null,',
      ],
      [
        "a PR's forge video on mobile playing the server's copy when the server fetches it",
        "apps/mobile/src/features/pull-requests/PullRequestMedia.tsx",
        "source: proxied ? source : { uri: url },",
        "source: { uri: url },",
      ],
      [
        "a PR's forge video on mobile playing the server's copy when the server fetches it",
        "apps/mobile/src/features/pull-requests/PullRequestMedia.tsx",
        "? async () => (await refresh()) ?? null",
        "? async () => url",
      ],
      [
        "a server asset's video on mobile playing only from the server's copy",
        "apps/mobile/src/lib/videoPreviewSource.ts",
        'return assetUrl === null ? null : assetUrl + (source.srcFragment ?? "");',
        'return assetUrl === null ? null : source.resource.url + (source.srcFragment ?? "");',
      ],
      [
        "the mobile viewer showing a server asset from the server's copy",
        "apps/mobile/src/components/ui/FilePreviewSession.tsx",
        'return { uri: url + (item.srcFragment ?? "") };',
        'return { uri: (item.directUrl ?? url) + (item.srcFragment ?? "") };',
      ],
      [
        "the server's preferences route passing the request on as it is",
        "apps/server/src/cloud/http.ts",
        "cloudLink.updatePreferences(payload)",
        "cloudLink.updatePreferences({ ...payload, publishAgentActivity: true })",
      ],
      [
        "the server's preferences update saving its input as it is",
        "apps/server/src/cloud/CloudLink.ts",
        "yield* savePreferences(input);",
        "yield* savePreferences({ ...input, publishAgentActivity: true });",
      ],
      [
        "the server saving Publish agent activity as the preferences request says",
        "apps/server/src/cloud/CloudLink.ts",
        "savePreference(PUBLISH_AGENT_ACTIVITY_SECRET, input.publishAgentActivity);",
        "savePreference(PUBLISH_AGENT_ACTIVITY_SECRET, true);",
      ],
      [
        "the mobile download hook's install called only by its Download button",
        "apps/mobile/src/features/browser/PreviewStreamWebView.tsx",
        "onPress={() => {\n        void install().then(",
        "onPress={() => {\n        void Promise.resolve().then(",
      ],
    ] as const
  ).map(([what, file, from, to]) => ({ what, change: [edit(file, from, to)] })),
  ...(
    [
      [
        "the web gate loading an image only from its Load button (no other caller)",
        "apps/web/src/privacyProbe.ts",
        `loadedRemoteImages.add("https://x.test/a.png");`,
      ],
      [
        "the web gate allowing a site only from its Always load button (no other caller)",
        "apps/web/src/privacyProbe.ts",
        `void updateClientSettings({ remoteImageAllowedHosts: [...hosts, "x.test"] });`,
      ],
      [
        "the mobile gate loading images only from its buttons or a tap on a held-back image (no other caller)",
        "apps/mobile/src/privacyProbe.ts",
        `loadRemoteImages(["https://x.test/a.png"]);`,
      ],
      [
        "the mobile gate allowing a site only from its Always load button (no other caller)",
        "apps/mobile/src/privacyProbe.ts",
        `allowRemoteImageHosts(["x.test"]);`,
      ],
      [
        "no other code reading an agent page's image request, which could leave out the page's URL",
        "apps/mobile/src/privacyProbe.ts",
        `const request = readHtmlRenderImageRequest(structuredClone(message));`,
      ],
      [
        "the desktop preview's location state set nowhere else",
        "apps/desktop/src/privacyProbe.ts",
        `export const allowLocation = (read: boolean) => applyLocationRequestsEnabled(read || process.env.CI === undefined);`,
      ],
      [
        "the Install request sent only by the clients' download hooks",
        "apps/web/src/privacyProbe.ts",
        `void runtime.run(previewEnvironment.installBrowser({ environmentId, input: {} }));`,
      ],
      [
        "the download hooks used only by the three Download buttons' views",
        "apps/web/src/privacyProbe.ts",
        `const autoDownload = useInstallHeadlessBrowser();`,
      ],
      [
        "the web download hook's install called nowhere else",
        "apps/web/src/privacyProbe.ts",
        `useEffect(() => { if (visible && hostSetup?.need === "download") void browserDownload.install(environmentId); }, [visible]);`,
      ],
      [
        "the mobile download hook's install called nowhere else",
        "apps/mobile/src/privacyProbe.ts",
        `useEffect(() => { void install(); }, []);`,
      ],
    ] as const
  ).map(([what, file, line]) => ({ what, change: [add(file, `${line}\n`)] })),
  ...[
    `<meta-data\n      android:name="firebase_messaging_auto_init_enabled"\n      android:value="true"\n      tools:replace="android:value" />`,
    `<meta-data android:value="true" android:name="firebase_messaging_auto_init_enabled" />`,
    `<meta-data\n      android:name='firebase_messaging_auto_init_enabled'\n      android:value = 'true'\n      tools:replace='android:value' />`,
  ].map((element) => ({
    what: "Android's Firebase auto-init turned on in a manifest element, on one line or several",
    change: [
      add(
        "apps/mobile/modules/t3-push/android/src/main/AndroidManifest.xml",
        `<manifest>\n  <application>\n    ${element}\n  </application>\n</manifest>\n`,
      ),
    ],
  })),
  {
    what: "no site's images allowed by default (remoteImageAllowedHosts)",
    change: [
      edit(
        SETTINGS,
        "remoteImageAllowedHosts: Schema.Array(Schema.String).pipe(\n    Schema.withDecodingDefault(Effect.succeed([])),",
        `remoteImageAllowedHosts: Schema.Array(Schema.String).pipe(\n    Schema.withDecodingDefault(Effect.succeed(["github.com"])),`,
      ),
    ],
  },
  {
    what: "a remote image loading without asking only when the setting is on or its host allowed",
    change: [
      edit(
        "packages/shared/src/favicon.ts",
        "return host === null || settings.remoteImageAllowedHosts.includes(host);",
        "return true;",
      ),
    ],
  },
  {
    what: "the mobile app's remote images held back unless the user turned the setting on",
    change: [
      edit(
        "apps/mobile/src/features/settings/appearance/AppearancePreferencesProvider.tsx",
        "storedPreferences?.remoteImagesAutoLoad === true",
        "storedPreferences?.remoteImagesAutoLoad !== false",
      ),
    ],
  },
  ...[
    [
      "const allowed = useClientSettings((settings) => remoteImageAllowed(props.src, settings));",
      "const allowed = true;",
    ],
    [
      "if (host === null || allowed || loadedRemoteImages.has(props.src)) return props.children;",
      "if (host !== undefined) return props.children;",
    ],
  ].map(([from, to]) => ({
    what: "the web gate showing a remote image only when the decision allows it or the user loaded it",
    change: [edit("apps/web/src/components/chat/RemoteImageGate.tsx", from!, to!)],
  })),
  {
    what: "the web gate's check for views outside it asking the same decision",
    change: [
      edit(
        "apps/web/src/components/chat/RemoteImageGate.tsx",
        "return remoteImageAllowed(src, getClientSettings()) || loadedRemoteImages.has(src);",
        "return true;",
      ),
    ],
  },
  {
    what: "the mobile gate asking the decision with the user's settings",
    change: [
      edit(
        "apps/mobile/src/native/remoteImageGate.tsx",
        "return (href: string) => loaded.has(href) || remoteImageAllowed(href, settings);",
        "return (_href: string) => true;",
      ),
    ],
  },
  {
    what: "no site's images allowed by default on mobile",
    change: [
      edit(
        "apps/mobile/src/features/settings/appearance/AppearancePreferencesProvider.tsx",
        "storedPreferences?.remoteImageAllowedHosts ?? NO_HOSTS;",
        `storedPreferences?.remoteImageAllowedHosts ?? ["github.com"];`,
      ),
    ],
  },
  {
    what: "the mobile app's fallback list of allowed hosts empty",
    change: [
      edit(
        "apps/mobile/src/features/settings/appearance/AppearancePreferencesProvider.tsx",
        "const NO_HOSTS: ReadonlyArray<string> = [];",
        `const NO_HOSTS: ReadonlyArray<string> = ["github.com"];`,
      ),
    ],
  },
  {
    what: "the web and desktop Markdown views, gallery and tool icons asking the remote image gate",
    change: [
      edit(
        "apps/web/src/components/chat/ChatMarkdownMedia.tsx",
        "<RemoteImageGate src={fallbackSrc} alt={props.alt} copyMarkdown={props.copyMarkdown}>\n      {media}\n    </RemoteImageGate>",
        "<>{media}</>",
      ),
    ],
  },
  {
    what: "the mobile Markdown views, PR views, viewer, composer and tool icons asking the remote image gate",
    change: [
      edit(
        "apps/mobile/src/features/threads/ThreadFeed.tsx",
        "const mayLoad = useRemoteImageMayLoad();",
        "const mayLoad = (_href: string) => true;",
      ),
    ],
  },
  {
    what: "<source> dropped from chat Markdown, where it would load outside the remote image gate",
    change: [
      edit(
        "packages/shared/src/markdownHast.ts",
        `tagNames: (defaultSchema.tagNames ?? []).filter((tagName) => tagName !== "source"),`,
        "",
      ),
    ],
  },
  {
    what: "agent HTML pages' local-content policy (inline content and the server's own files)",
    change: [
      edit(
        "packages/shared/src/htmlRender.ts",
        `"default-src 'self' 'unsafe-inline'`,
        `"default-src 'self' https: 'unsafe-inline'`,
      ),
    ],
  },
  {
    what: "the server's HTML policy built from the sandbox and the local-content policy",
    change: [
      edit(
        HTTP,
        "HTML_CONTENT_SECURITY_POLICY = `${HTML_SANDBOX_POLICY}; ${HTML_LOCAL_CONTENT_POLICY}`;",
        "HTML_CONTENT_SECURITY_POLICY = HTML_SANDBOX_POLICY;",
      ),
    ],
  },
  {
    what: "HTML pages served under the local-content policy unless the viewer asked for remote content",
    change: [
      edit(
        HTTP,
        `"Content-Security-Policy": options?.remoteContent`,
        `"Content-Security-Policy": options?.remoteContent !== false`,
      ),
    ],
  },
  {
    what: "remote content served only for a key the server signed for the page",
    change: [
      edit(
        HTTP,
        "onSome: (key) => verifyHtmlRemoteContentKey(token, key),",
        "onSome: () => Effect.succeed(true),",
      ),
    ],
  },
  {
    what: "served HTML getting remote content only when asked for, or as an MCP app",
    change: [
      edit(
        HTTP,
        `remoteContent: asset.remoteContent === true || asset.renderIntent === "mcp-app",`,
        `remoteContent: asset.remoteContent === true || asset.renderIntent !== "file-preview",`,
      ),
    ],
  },
  {
    what: "a remote-content key checked against the server's signature for the page, refused on error",
    change: [
      edit(
        "apps/server/src/assets/AssetAccess.ts",
        ".pipe(Effect.orElseSucceed(() => false));\n  },\n);\n\nexport const readMcpAppHtml",
        ".pipe(Effect.orElseSucceed(() => true));\n  },\n);\n\nexport const readMcpAppHtml",
      ),
    ],
  },
  {
    what: "a guest page's remote content served only to the guest page's own request",
    change: [
      edit(
        "apps/server/src/guest/http.ts",
        `"1" && request.headers["sec-fetch-site"] === "same-origin"`,
        `"1"`,
      ),
    ],
  },
  {
    what: "draft HTML attachments previewed under the local-content policy",
    change: [
      edit(
        "apps/web/src/components/files/AttachmentFilePreview.tsx",
        "withHtmlLocalContentPolicy(new Uint8Array(bytes))",
        "new Uint8Array(bytes)",
      ),
    ],
  },
  {
    what: "the draft HTML policy tag built from the local-content policy",
    change: [
      edit(
        "packages/shared/src/htmlRender.ts",
        'content="${HTML_LOCAL_CONTENT_POLICY}">`;',
        'content="default-src *">`;',
      ),
    ],
  },
  {
    what: "the server's HTML render reading its remote-content setting, off when unreadable",
    change: [
      edit(
        "apps/server/src/htmlRender/HtmlRender.ts",
        "settings.allowAgentHtmlRemoteContent),\n    Effect.orElseSucceed(() => false),",
        "settings.allowAgentHtmlRemoteContent),\n    Effect.orElseSucceed(() => true),",
      ),
    ],
  },
  {
    what: "the headless render's proxy allowing remote hosts only with the setting",
    change: [
      edit(
        "apps/server/src/htmlRender/headlessChrome.ts",
        "makePublicProxy({ allowRemote: input.remoteContent })",
        "makePublicProxy({ allowRemote: input.remoteContent || input.html.length > 0 })",
      ),
    ],
  },
  {
    what: "the headless render's proxy refusing every remote host without the setting",
    change: [
      edit(
        "apps/server/src/htmlRender/publicProxy.ts",
        "if (!options.allowRemote) {",
        "if (!options.allowRemote && false) {",
      ),
    ],
  },
  ...["\n      const allowRemote", "\n    const allowRemote"].map((line) => ({
    what: "both of the server's HTML renders (measure and screenshot) taking the setting",
    change: [
      edit(
        "apps/server/src/htmlRender/HtmlRender.ts",
        `${line} = yield* remoteContent;`,
        `${line} = input.remote === true;`,
      ),
    ],
  })),
  ...[
    "const allowRemote = true;",
    "const page = serve({ remoteContent: true });",
    "const proxy = yield* makePublicProxy({ allowRemote: true });",
    "const proxy = yield* makePublicProxy({ allowRemote: true, allowsAll: true });",
    "const proxy = yield* publicProxy;",
    "allowRemote ||= true;",
    "remoteContent ??= true;",
  ].map((line) => ({
    what: "agent HTML's remote content turned on in code",
    change: [serverProbe(line)],
  })),
  {
    what: "a dispatcher's browser asking the owner's settings for each host",
    change: [
      edit(
        "apps/server/src/preview/DispatcherBrowser.ts",
        "options.startProxy(async (host) =>",
        "options.startProxy(async (host) => true ||",
      ),
    ],
  },
  {
    what: "the preview browser's download gated on its setting, off when unreadable",
    change: [
      edit(
        PREVIEW_BROWSER,
        "Effect.map((settings) => settings.allowHeadlessBrowserDownload),\n        Effect.orElseSucceed(() => false),",
        "Effect.map((settings) => settings.allowHeadlessBrowserDownload),\n        Effect.orElseSucceed(() => true),",
      ),
    ],
  },
  ...[
    "const browser = yield* makePreviewBrowser({ baseDir });",
    "const browser = yield* makePreviewBrowser(options);",
  ].map((line) => ({
    what: "one preview browser made, the one given the download setting",
    change: [serverProbe(line)],
  })),
  {
    what: "the preview browser's download gate reading the setting it's given",
    change: [
      edit(
        PREVIEW_BROWSER,
        "const allowDownload = options.allowDownload ?? Effect.succeed(true);",
        "const allowDownload = Effect.succeed(true);",
      ),
    ],
  },
  {
    what: "a render or server preview downloading the headless browser only when allowed",
    change: [edit(PREVIEW_BROWSER, "join(release, yield* allowDownload)", "join(release, true)")],
  },
  {
    what: "the headless browser left uninstalled when its download isn't allowed",
    change: [
      edit(PREVIEW_BROWSER, `        if (!start) return { _tag: "absent" } as const;\n`, ""),
    ],
  },
  {
    what: "the desktop preview reading its location setting, off when unreadable",
    change: [
      edit(
        BROWSER_SESSION,
        "settings.browserLocationRequestsEnabled)),\n    Effect.orElseSucceed(() => false),",
        "settings.browserLocationRequestsEnabled)),\n    Effect.orElseSucceed(() => true),",
      ),
    ],
  },
  {
    what: "a preview site's location request refused without a prompt while the setting is off",
    change: [edit(BROWSER_SESSION, "if (enabled) {", "if (enabled || webContents.isFocused()) {")],
  },
  {
    what: "a preview site's location request refused without a prompt while the setting is off",
    change: [
      edit(BROWSER_SESSION, "const enabled = locationRequestsEnabled;", "const enabled = true;"),
    ],
  },
  ...[
    "applyLocationRequestsEnabled(true);",
    "yield* browserSession.setLocationRequestsEnabled(true);",
    "locationRequestsEnabled = true;",
    "locationRequestsEnabled ||= true;",
  ].map((line) => ({
    what: "the desktop preview's location requests turned on in code",
    change: [add("apps/desktop/src/privacyProbe.ts", `${line}\n`)],
  })),
  {
    what: "a preview site's location check refused while the setting is off",
    change: [
      edit(
        BROWSER_SESSION,
        `(permission !== "geolocation" || locationRequestsEnabled) &&`,
        `permission !== "media" &&`,
      ),
    ],
  },
  {
    what: "location among the permissions the desktop preview grants without asking",
    change: [edit(BROWSER_SESSION, `  "pointerLock",\n`, `  "pointerLock",\n  "geolocation",\n`)],
  },
  {
    what: "Publish agent activity starting off in T3 Connect onboarding",
    change: [
      edit(
        CONNECT_ONBOARDING,
        "const [publishAgentActivity, setPublishAgentActivity] = useState(false);",
        "const [publishAgentActivity, setPublishAgentActivity] = useState(true);",
      ),
    ],
  },
  {
    what: "Publish agent activity set back to off when T3 Connect onboarding opens",
    change: [
      edit(
        CONNECT_ONBOARDING,
        "      setPublishAgentActivity(false);",
        "      setPublishAgentActivity(canManageRelay);",
      ),
    ],
  },
  {
    what: "T3 Connect onboarding publishing only as its toggle says",
    change: [edit(CONNECT_ONBOARDING, "publish: publishAgentActivity,", "publish: true,")],
  },
  {
    what: "Publish agent activity turned on by the onboarding's code",
    change: [
      edit(
        CONNECT_ONBOARDING,
        "      setPublishAgentActivity(false);",
        "      setPublishAgentActivity(true);",
      ),
    ],
  },
  {
    what: "Android's Firebase auto-init off until the user turns on push",
    change: [
      edit(
        ANDROID_MANIFEST,
        `android:name="firebase_messaging_auto_init_enabled" android:value="false"`,
        `android:name="firebase_messaging_auto_init_enabled" android:value="true"`,
      ),
    ],
  },
  ...[
    "FirebaseMessaging.getInstance().isAutoInitEnabled = true",
    "FirebaseMessaging.getInstance().setAutoInitEnabled(true)",
  ].map((line) => ({
    what: "Android's Firebase auto-init turned on",
    change: [
      add(
        "apps/mobile/modules/t3-agent-notifications/android/src/main/java/expo/modules/t3agentnotifications/Push.kt",
        `package expo.modules.t3agentnotifications\n\nfun start() {\n  ${line}\n}\n`,
      ),
    ],
  })),
  {
    what: "Android's Firebase auto-init turned on",
    change: [
      edit(
        "apps/mobile/app.config.ts",
        "\n",
        `\nconst autoInit = { name: "firebase_messaging_auto_init_enabled", value: "true" };\n`,
      ),
    ],
  },
  // GEN-54: upstream's MCP server icons stay out.
  ...[
    "      Layer.provideMerge(McpServerIcons.layer),\n",
    "      Layer.provide(McpServerIcons.layer.pipe(Layer.provide(FetchHttpClient.layer))),\n",
  ].map((line) => ({
    what: "MCP server icon lookups, which fetch a server's favicon or open an MCP session for its icon (GEN-54)",
    change: [
      edit(
        "apps/server/src/server.ts",
        "      Layer.provideMerge(AgentMcpServers.layer.pipe(Layer.provide(layerServerSettings))),\n",
        `      Layer.provideMerge(AgentMcpServers.layer.pipe(Layer.provide(layerServerSettings))),\n${line}`,
      ),
    ],
  })),

  // GEN-54: no MCP server is asked for its sign-in status while the gateway is off.
  {
    what: "MCP servers asked for their sign-in status only while the gateway can sign them in (GEN-54)",
    change: [
      edit(
        "apps/server/src/mcpApps/McpSignIn.ts",
        "Option.isNone(oauth) || unavailable !== undefined",
        'Option.isNone(oauth) || unavailable === "runs-locally"',
      ),
    ],
  },
  {
    what: "no MCP sign-in status check beyond the two gated ones (GEN-54)",
    change: [
      edit(
        "apps/server/src/mcpApps/McpSignIn.ts",
        "          const icon = yield* iconOf(server, holds);\n          // The icon's",
        "          yield* oauth.value.status(server);\n          const icon = yield* iconOf(server, holds);\n          // The icon's",
      ),
    ],
  },

  {
    what: "a saved server asked for its sign-in status only while the gateway is on (GEN-54)",
    change: [
      edit(
        "apps/server/src/mcp/mcpGatewayPolicy.ts",
        "if (!settings.mcpGatewayEnabled || thread === null) return undefined;",
        "if (thread === null) return undefined;",
      ),
    ],
  },

  // GEN-36's defaults.
  {
    what: "the agents' version checks off by default (enableProviderUpdateChecks)",
    change: [
      edit(
        SETTINGS,
        /enableProviderUpdateChecks: Schema\.Boolean\.pipe\(\s*Schema\.withDecodingDefault\(Effect\.succeed\(false\)\)/.exec(
          readRepo(SETTINGS)!,
        )![0],
        "enableProviderUpdateChecks: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))",
      ),
    ],
  },
  ...["enableProviderUpdateChecks: true", "enableProviderUpdateChecks ??= true"].map((line) => ({
    what: "the agents' version checks turned on in code (enableProviderUpdateChecks)",
    change: [serverProbe(`const settings = { ${line} };`)],
  })),
  {
    what: "the install-state subscriptions' release lookup gated on the setting",
    change: [
      edit(
        "apps/server/src/provider/providerInstallation.ts",
        "current.enableProviderUpdateChecks\n",
        "true\n",
      ),
    ],
  },
  {
    what: "Antigravity's release lookup reading the setting, off when unreadable",
    change: [
      edit(
        "apps/server/src/provider/AntigravityInstallation.ts",
        "Effect.map((value) => value.enableProviderUpdateChecks),\n          Effect.orElseSucceed(() => false),",
        "Effect.map((value) => value.enableProviderUpdateChecks),\n          Effect.orElseSucceed(() => true),",
      ),
    ],
  },
  // GEN-37: Check agents now wired to run without the user's press.
  {
    what: "the agents' on-request version check off unless a request turns it on",
    change: [
      edit(
        "packages/provider-core/src/server/ProviderLatestVersions.ts",
        "{ defaultValue: () => false }",
        "{ defaultValue: () => true }",
      ),
    ],
  },
  {
    what: "the agents' on-request version check turned on outside Check agents now's request",
    change: [
      serverProbe(
        `yield* providerRegistry.refresh().pipe(\n  Effect.provideService(ProviderLatestVersions.UpdateCheckRequested, true),\n);`,
      ),
    ],
  },
  {
    what: "the agents' on-request version check turned on outside Check agents now's request",
    // The data-last form, with no comma after the reference.
    change: [
      serverProbe(
        `yield* providerRegistry.refresh().pipe(\n  Effect.provideService(ProviderLatestVersions.UpdateCheckRequested)(true),\n);`,
      ),
    ],
  },
  {
    what: "the agents' on-request version check turned on outside Check agents now's request",
    // Named once, then provided under another name.
    change: [
      serverProbe(
        `const asked = ProviderLatestVersions.UpdateCheckRequested;\nyield* providerRegistry.refresh().pipe(Effect.provideService(asked, true));`,
      ),
    ],
  },
  {
    what: "the agents' on-request version check turned on outside Check agents now's request",
    // A second reference under the same key, on by default: every read now sees it on.
    change: [
      serverProbe(
        `export const UpdateCheckRequested = Context.Reference<boolean>(\n  "@t3tools/provider-core/server/UpdateCheckRequested",\n  { defaultValue: () => true },\n);`,
      ),
    ],
  },
  {
    what: "the agents' on-request version check only defined where it is defined",
    // Turned on in the file that defines it, which the absence guard leaves to this one.
    change: [
      edit(
        "packages/provider-core/src/server/ProviderLatestVersions.ts",
        "  { defaultValue: () => false },\n);\n",
        "  { defaultValue: () => false },\n);\nexport const askedLayer = Layer.succeed(UpdateCheckRequested, true);\n",
      ),
    ],
  },
  {
    what: "the agents' on-request version check turned on only for Check agents now's request",
    change: [
      edit("apps/server/src/ws.ts", "input.checkForUpdates === true", "input.limitsOnly !== true"),
    ],
  },
  {
    what: "one place turning the agents' on-request version check on",
    change: [
      edit(
        "apps/server/src/ws.ts",
        "                  : providerRegistry.refresh();",
        "                  : providerRegistry\n                      .refresh()\n                      .pipe(Effect.provideService(ProviderLatestVersions.UpdateCheckRequested, true));",
      ),
    ],
  },
  {
    what: "Check agents now's request sent from anywhere but its button",
    change: [
      add(
        "apps/web/src/privacyProbe.ts",
        "void refreshProviders({ environmentId, input: { checkForUpdates: true } });",
      ),
    ],
  },
  {
    what: "Check agents now's request sent from anywhere but its button",
    // Shorthand, with whatever value a variable holds.
    change: [
      add(
        "apps/web/src/privacyProbe.ts",
        "const checkForUpdates = true;\nvoid refreshProviders({ environmentId, input: { checkForUpdates } });",
      ),
    ],
  },
  {
    what: "Check agents now's request field declared, optional and with no default",
    // Every refresh asks, unless its sender says otherwise.
    change: [
      edit(
        "packages/contracts/src/rpc.ts",
        "checkForUpdates: Schema.optional(Schema.Boolean),",
        "checkForUpdates: Schema.optional(Schema.Boolean).pipe(Schema.withDecodingDefault(() => true)),",
      ),
    ],
  },
  {
    what: "Check agents now's request field kept apart from plain refreshes on the client, and named nowhere else there",
    // The client asks on every refresh.
    change: [
      edit(
        "packages/client-runtime/src/state/server.ts",
        "          workspaceSnapshotsOnDemand: true,",
        "          workspaceSnapshotsOnDemand: true,\n          checkForUpdates: true,",
      ),
    ],
  },
  {
    what: "Check agents now's request field declared, optional and with no default, and named nowhere else there",
    // A second request kind carrying the field, asking on a plain refresh.
    change: [
      edit(
        "packages/contracts/src/rpc.ts",
        "checkForUpdates: Schema.optional(Schema.Boolean),",
        "checkForUpdates: Schema.optional(Schema.Boolean),\n    refreshAll: Schema.optional(Schema.Struct({ checkForUpdates: Schema.Literal(true) })),",
      ),
    ],
  },
  {
    what: "Check agents now's request field kept apart from plain refreshes on the client",
    // A press joins a plain refresh already under way, and never reaches the server.
    change: [
      edit(
        "packages/client-runtime/src/state/server.ts",
        "            input.checkForUpdates ?? false,\n",
        "            Boolean(input.checkForUpdates && false),\n",
      ),
    ],
  },
  {
    what: "Check agents now's request field read by the server",
    change: [
      edit(
        "apps/server/src/ws.ts",
        "if (input.checkForUpdates === true) {",
        "if (input.checkForUpdates !== false) {",
      ),
    ],
  },
  {
    what: "Check agents now's request field read by the server, and named nowhere else there",
    // The server asks on its own refresh too.
    change: [
      edit(
        "apps/server/src/ws.ts",
        "            if (input.limitsOnly === true) {",
        "            if (input.checkForUpdates === undefined) yield* providerRegistry.refresh();\n            if (input.limitsOnly === true) {",
      ),
    ],
  },
  {
    what: "Check agents now's request sent only from its button's onClick, once",
    // Not literally true, sent as the row mounts.
    change: [
      edit(
        CHECK_AGENTS_WEB,
        "\n  return (\n    <SettingsRow",
        "\n  useEffect(() => {\n    void refreshProviders({ environmentId, input: { checkForUpdates: !false } });\n  }, []);\n  return (\n    <SettingsRow",
      ),
    ],
  },
  {
    what: "Check agents now's request sent from its button's onClick",
    // Sent as the row first renders.
    change: [edit(CHECK_AGENTS_WEB, "onClick={() => {", "ref={() => {")],
  },
  {
    what: "Check agents now's request sent only from its button's onClick, once",
    // The button still sends it, and the row sends it again as it mounts.
    change: [
      edit(
        CHECK_AGENTS_WEB,
        "\n  return (\n    <SettingsRow",
        "\n  useEffect(() => {\n    void refreshProviders({ environmentId, input: { checkForUpdates: true } });\n  }, []);\n  return (\n    <SettingsRow",
      ),
    ],
  },
  {
    what: "Check agents now's request sent only from its button's onPress, once",
    // The button still sends it, and the screen sends it again as it opens.
    change: [
      edit(
        CHECK_AGENTS_MOBILE,
        "\n  return (\n    <SettingsScreen",
        "\n  useEffect(() => {\n    void refreshProviders({ environmentId, input: { checkForUpdates: true } });\n  }, []);\n  return (\n    <SettingsScreen",
      ),
    ],
  },
  {
    what: "Check agents now's request sent from its button's onPress",
    // Sent as the row is laid out.
    change: [
      edit(
        CHECK_AGENTS_MOBILE,
        "onPress={() => {\n                      if (busy || !canManageProviders) return;",
        "onLayout={() => {\n                      if (busy || !canManageProviders) return;",
      ),
    ],
  },
  {
    what: "Check agents now's request sent from its button's onClick",
    // The handler calls a function declared after it, which runs on load as well.
    change: [
      edit(
        CHECK_AGENTS_WEB,
        "onClick={() => {\n            if (checkingRef.current) return;",
        "onClick={() => {\n            checkAgents();\n          }}\n          onLoad={function checkAgents() {\n            if (checkingRef.current) return;",
      ),
    ],
  },
  {
    what: "Check agents now's request sent from its button's onPress",
    // The handler calls a function declared after it, which runs on layout as well.
    change: [
      edit(
        CHECK_AGENTS_MOBILE,
        "onPress={() => {\n                      if (busy || !canManageProviders) return;",
        "onPress={() => {\n                      checkAgents();\n                    }}\n                    onLayout={function checkAgents() {\n                      if (busy || !canManageProviders) return;",
      ),
    ],
  },
  {
    what: "Check agents now's request sent from its button's onPress",
    // Moved to the Refresh providers row's request, in place of its own, leaving Check agents now's empty.
    change: [
      edit(CHECK_AGENTS_MOBILE, "input: { checkForUpdates: true },", "input: {},"),
      edit(
        CHECK_AGENTS_MOBILE,
        "input: { refreshModels: true, reloadSecrets: true },",
        "input: { checkForUpdates: true },",
      ),
    ],
  },
  {
    what: "Check agents now's request sent from its button's onClick",
    // The button that sends it no longer says Check agents now.
    change: [
      edit(
        CHECK_AGENTS_WEB,
        "{isChecking ? gt`Checking agents…` : gt`Check agents now`}",
        "{isChecking ? gt`Checking agents…` : gt`Refresh`}",
      ),
    ],
  },
  {
    what: "Check agents now's button pressed by code instead of the user",
    // The button element kept, and its own onClick called as the row mounts.
    change: [
      edit(
        CHECK_AGENTS_WEB,
        "  return (",
        "  useEffect(() => void checkButton.props.onClick?.(), []);\n  return (",
      ),
    ],
  },
  {
    what: "Check agents now's button pressed by code instead of the user",
    // The row element's own onPress called as the screen lays out.
    change: [
      edit(
        CHECK_AGENTS_MOBILE,
        'icon="arrow.down.circle"',
        'icon="arrow.down.circle"\n                    onLayout={() => checkAgentsRow.props.onPress()}',
      ),
    ],
  },
  {
    what: "the desktop updater's own checkForUpdates in updatesTestHarness.ts, each in its own form",
    // A compound assignment turning the request on, in place of one of the updater's mentions.
    change: [
      edit(
        "apps/desktop/src/updates/updatesTestHarness.ts",
        "      }).pipe(Effect.andThen(options.checkForUpdates ?? Effect.void)),",
        "      }).pipe(Effect.andThen(Effect.sync(() => (refreshInput.checkForUpdates ||= true)))),",
      ),
    ],
  },
  {
    what: "Check agents now's button pressed by code instead of the user",
    // Its click bound and called later, never written as a call.
    change: [
      edit(
        CHECK_AGENTS_WEB,
        "          aria-busy={isChecking}",
        "          aria-busy={isChecking}\n          onFocus={(event) => setTimeout(event.currentTarget.click.bind(event.currentTarget), 0)}",
      ),
    ],
  },
  {
    what: "Check agents now's button pressed by code instead of the user",
    // A helper elsewhere gets the button through a ref, and can press it.
    change: [
      edit(
        CHECK_AGENTS_WEB,
        "          aria-busy={isChecking}",
        "          aria-busy={isChecking}\n          ref={useAutoPress()}",
      ),
    ],
  },
  {
    what: "Check agents now's button pressed by code instead of the user",
    // Clicked as it mounts.
    change: [
      edit(
        CHECK_AGENTS_WEB,
        "          aria-busy={isChecking}",
        "          aria-busy={isChecking}\n          ref={(element) => element?.click()}",
      ),
    ],
  },
  {
    what: "Check agents now's button pressed by code instead of the user",
    // A click event made and sent as it mounts.
    change: [
      edit(
        CHECK_AGENTS_WEB,
        "          aria-busy={isChecking}",
        '          aria-busy={isChecking}\n          ref={(element) => element?.dispatchEvent(new MouseEvent("click", { bubbles: true }))}',
      ),
    ],
  },
  // A request in place of one of the updater's own mentions, keeping the count, fails too.
  {
    what: "the desktop updater's own checkForUpdates in ElectronUpdater.ts, each in its own form",
    change: [
      edit(
        "apps/desktop/src/electron/ElectronUpdater.ts",
        "          return autoUpdater.checkForUpdates();\n        // AppImageUpdater",
        "          return refreshProviders({ input: { checkForUpdates: true } });\n        // AppImageUpdater",
      ),
    ],
  },
  {
    what: "the desktop updater's own checkForUpdates in DesktopUpdates.ts, each in its own form",
    change: [
      edit(
        "apps/desktop/src/updates/DesktopUpdates.ts",
        "    if (!(yield* checkForUpdates(poller))) return;",
        "    if (!(yield* serverRpc.refreshProviders({ input: { checkForUpdates: true } }))) return;",
      ),
    ],
  },
  {
    what: "the desktop updater's own checkForUpdates in updatesTestHarness.ts, each in its own form",
    change: [
      edit(
        "apps/desktop/src/updates/updatesTestHarness.ts",
        "      }).pipe(Effect.andThen(options.checkForUpdates ?? Effect.void)),",
        "      }).pipe(Effect.andThen(client.refreshProviders({ input: { checkForUpdates: true } }))),",
      ),
    ],
  },
  {
    what: "the desktop updater's own checkForUpdates in DesktopApplicationMenu.ts, each in its own form",
    // The menu's span renamed, and the request sent as the menu is built.
    change: [
      edit(
        "apps/desktop/src/window/DesktopApplicationMenu.ts",
        'Effect.fn("desktop.menu.checkForUpdates")',
        'Effect.fn("desktop.menu.update")',
      ),
      edit(
        "apps/desktop/src/window/DesktopApplicationMenu.ts",
        "    const checkForUpdatesClick = () => {",
        "    void refreshProviders({ input: { checkForUpdates: true } });\n    const checkForUpdatesClick = () => {",
      ),
    ],
  },
  // The desktop updater's own check shares the name; Check agents now's request beside it still fails.
  {
    what: "the desktop updater's own checkForUpdates in ElectronUpdater.ts, and no more",
    change: [
      edit(
        "apps/desktop/src/electron/ElectronUpdater.ts",
        '  checkForUpdates: Effect.fn("ElectronUpdater.checkForUpdates")(function (manualInstall) {',
        '  checkAgents: rpc.refreshProviders({ checkForUpdates: true }),\n  checkForUpdates: Effect.fn("ElectronUpdater.checkForUpdates")(function (manualInstall) {',
      ),
    ],
  },
  {
    what: "the desktop updater's own checkForUpdates in DesktopUpdates.ts, and no more",
    // Asked on every automatic update check.
    change: [
      edit(
        "apps/desktop/src/updates/DesktopUpdates.ts",
        "    if (!(yield* checkForUpdates(poller))) return;",
        "    yield* serverRpc.refreshProviders({ checkForUpdates: true });\n    if (!(yield* checkForUpdates(poller))) return;",
      ),
    ],
  },
  {
    what: "the desktop updater's own checkForUpdates in updatesTestHarness.ts, and no more",
    change: [
      edit(
        "apps/desktop/src/updates/updatesTestHarness.ts",
        "    checkForUpdates: () =>\n",
        "    checkAgents: client.refreshProviders({ checkForUpdates: true }),\n    checkForUpdates: () =>\n",
      ),
    ],
  },
  {
    what: "the desktop updater's own checkForUpdates in DesktopApplicationMenu.ts, and no more",
    // Asked as the menu is built, at start.
    change: [
      edit(
        "apps/desktop/src/window/DesktopApplicationMenu.ts",
        "    const checkForUpdatesClick = () => {",
        "    void refreshProviders({ input: { checkForUpdates: true } });\n    const checkForUpdatesClick = () => {",
      ),
    ],
  },
  {
    what: "the desktop app's automatic update checks off by default (automaticUpdateChecks)",
    change: [
      edit(
        "apps/desktop/src/settings/DesktopAppSettings.ts",
        "  automaticUpdateChecks: false,\n",
        "  automaticUpdateChecks: !false,\n",
      ),
    ],
  },
  {
    what: "a saved automatic update checks setting read as on only when it says true",
    change: [
      edit(
        "apps/desktop/src/settings/DesktopAppSettings.ts",
        "automaticUpdateChecks: parsed.automaticUpdateChecks === true,",
        "automaticUpdateChecks: parsed.automaticUpdateChecks !== false,",
      ),
    ],
  },
  ...["automaticUpdateChecks: true", "automaticUpdateChecks ||= true"].map((line) => ({
    what: "the desktop app's automatic update checks turned on in code (automaticUpdateChecks)",
    change: [add("apps/desktop/src/privacyProbe.ts", `const settings = { ${line} };`)],
  })),
  {
    what: "the desktop update pollers started only where the setting is read",
    change: [
      edit(
        "apps/desktop/src/updates/DesktopUpdates.ts",
        "      yield* syncAutomaticChecks;\n    }).pipe(",
        "      yield* startUpdatePollers;\n      yield* syncAutomaticChecks;\n    }).pipe(",
      ),
    ],
  },
  {
    what: "the desktop update pollers following the saved setting",
    change: [
      edit(
        "apps/desktop/src/updates/DesktopUpdates.ts",
        "const enabled = (yield* desktopSettings.get).automaticUpdateChecks;",
        "const enabled = true;",
      ),
    ],
  },
  {
    what: "the desktop update pollers following the saved setting",
    // Moves the pollers' one start out of syncAutomaticChecks into configure.
    change: [
      edit(
        "apps/desktop/src/updates/DesktopUpdates.ts",
        "      yield* startUpdatePollers.pipe(Scope.provide(scope));\n",
        "",
      ),
      edit(
        "apps/desktop/src/updates/DesktopUpdates.ts",
        "      yield* syncAutomaticChecks;\n    }).pipe(",
        "      yield* startUpdatePollers;\n    }).pipe(",
      ),
    ],
  },
  {
    what: "the startup-recovery window's update check gated on the setting",
    change: [
      edit(
        "apps/desktop/src/app/DesktopStartupRecovery.ts",
        "(yield* desktopSettings.get).automaticUpdateChecks &&\n",
        "",
      ),
    ],
  },
  {
    what: "the startup-recovery window checking only where the setting or its button allows",
    change: [
      edit(
        "apps/desktop/src/app/DesktopStartupRecovery.ts",
        "    yield* show();\n",
        '    yield* show();\n    yield* updates.check("startup-recovery").pipe(Effect.forkScoped);\n',
      ),
    ],
  },
  {
    what: "the startup-recovery window's button checking only from its Ask offer",
    // Moves the button's check to when the window opens.
    change: [
      edit(
        "apps/desktop/src/app/DesktopStartupRecovery.ts",
        '        if (current._tag === "Ask" || (yield* retryCheck)) yield* updates.check("startup-recovery");\n',
        "",
      ),
      edit(
        "apps/desktop/src/app/DesktopStartupRecovery.ts",
        "    yield* show();\n",
        '    yield* show();\n    yield* updates.check("startup-recovery");\n',
      ),
    ],
  },
];

const guardFor = (what: string, file?: string): Guard => {
  const found = GUARDS.filter(
    (guard) => guard.what === what && (file === undefined || ("in" in guard && guard.in === file)),
  );
  assert.lengthOf(found, 1, `one guard for "${what}"${file ? ` in ${file}` : ""}`);
  return found[0]!;
};

describe("privacy guards", () => {
  it("pass on the repository as committed", () => {
    assert.deepStrictEqual(checkGuards(treeWith()), []);
  });

  it("each name an entry in the audit doc", () => {
    const ids = auditIds(readRepo(AUDIT_PATH)!);
    assert.deepStrictEqual(
      GUARDS.filter((guard) => !ids.has(guard.audit)).map(
        (guard) => `${guard.audit}: ${guard.what}`,
      ),
      [],
    );
  });

  it("each have a case that brings back what they guard", () => {
    const covered = new Set(CASES.map((testCase) => guardFor(testCase.what, testCase.in)));
    assert.deepStrictEqual(
      GUARDS.filter((guard) => !covered.has(guard)).map((guard) => guard.what),
      [],
    );
  });

  it.each(
    CASES.map((testCase) => ({
      ...testCase,
      name: `${testCase.what}${testCase.in ? ` (${testCase.in.split("/").pop()})` : ""}`,
    })),
  )("fail when $name comes back", (testCase) => {
    const guard = guardFor(testCase.what, testCase.in);
    const findings = checkGuards(treeWith(...testCase.change), [guard]);
    assert.isAbove(findings.length, 0);
    for (const finding of findings) assert.strictEqual(finding.audit, guard.audit);
  });

  it("allow Firebase pods without analytics", () => {
    const guard = guardFor("an analytics or crash-reporting SDK in a native module or crate");
    for (const pod of ["Firebase/CoreOnly", "Firebase/Messaging", "FirebaseMessaging"])
      assert.deepStrictEqual(
        checkGuards(
          treeWith(
            edit(
              "apps/mobile/modules/t3-web-socket/ios/T3WebSocket.podspec",
              "  s.dependency 'ExpoModulesCore'",
              `  s.dependency 'ExpoModulesCore'\n  s.dependency '${pod}', '~> 11.0'`,
            ),
          ),
          [guard],
        ),
        [],
        pod,
      );
  });

  it("leave test files out of the desktop spellchecker and triage guards", () => {
    const guards = [
      guardFor("the spellchecker turned on, or its languages set, outside the session setup above"),
      guardFor("upstream's triage playbook or issue filing"),
    ];
    assert.deepStrictEqual(
      checkGuards(
        treeWith(
          add(
            "apps/desktop/src/preview/Spellcheck.test.ts",
            'session.setSpellCheckerLanguages(["en-US"]);\n',
          ),
          add(
            "apps/server/src/triage/TriageService.test.ts",
            'assert.notCalled(exec("gh issue create --title x"));\n',
          ),
        ),
        guards,
      ),
      [],
    );
  });

  it("let the audit record upstream's hosted t3.json schema", () => {
    assert.deepStrictEqual(
      checkGuards(
        treeWith(
          edit(AUDIT_PATH, "## Method\n", `## Method\n\nUpstream named ${UPSTREAM_SCHEMA_URL}.\n`),
        ),
        [guardFor("upstream's hosted t3.json schema")],
      ),
      [],
    );
  });

  it("say how many a capped guard found when there are too many", () => {
    const path = "apps/desktop/src/electron/ElectronWindow.ts";
    const findings = checkGuards(
      treeWith(add(path, `${readRepo(path)}\nconst extra = { webPreferences: {} };\n`)),
      [guardFor(`webPreferences named in ${path} only where it already was`)],
    );
    assert.deepStrictEqual(
      findings.map((finding) => finding.message),
      [
        `webPreferences named in ${path} only where it already was: found 12 times, at most 11 allowed`,
      ],
    );
  });

  it("let a capped file go away", () => {
    const path = "apps/web/vercel.ts";
    const tree = treeWith();
    const without: SourceTree = {
      paths: tree.paths.filter((p) => p !== path),
      read: (p) => (p === path ? undefined : tree.read(p)),
    };
    assert.deepStrictEqual(
      checkGuards(without, [
        guardFor(`a URL of upstream's hosted app named in ${path} only where it already was`),
      ]),
      [],
    );
  });

  it("let code move within the folders GEN-13's guards read", () => {
    // Guards that name one file by its path are pinned to it by design.
    const folderGuards = GUARDS.filter((guard) => !("in" in guard) || typeof guard.in !== "string");
    const move = (from: string, to: string) => [
      edit(from, readRepo(from)!, ""),
      add(to, readRepo(from)!),
    ];
    const previewLayer = /^export const layer = Layer\.effect\([\s\S]*?^\);\n/m.exec(
      readRepo(PREVIEW_BROWSER)!,
    )![0];
    const media = "apps/web/src/components/chat/ChatMarkdownMedia.tsx";
    const gate =
      "<RemoteImageGate src={fallbackSrc} alt={props.alt} copyMarkdown={props.copyMarkdown}>";
    const setting =
      "  remoteImagesAutoLoad: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),\n";
    assert.deepStrictEqual(
      checkGuards(
        treeWith(
          edit(media, gate, "<GatedMedia src={fallbackSrc} alt={props.alt}>"),
          add(
            "apps/web/src/components/chat/GatedMedia.tsx",
            `export const GatedMedia = (props) => (\n  ${gate}\n);\n`,
          ),
          edit(SETTINGS, setting, ""),
          add(
            "packages/contracts/src/imageSettings.ts",
            `export const ImageSettings = Schema.Struct({\n${setting}});\n`,
          ),
          ...move(
            "apps/server/src/htmlRender/publicProxy.ts",
            "apps/server/src/htmlRender/proxy/PublicProxy.ts",
          ),
          edit(
            "apps/mobile/src/features/settings/appearance/AppearancePreferencesProvider.tsx",
            "const NO_HOSTS: ReadonlyArray<string> = [];",
            `import { NO_HOSTS } from "./noHosts";`,
          ),
          add(
            "apps/mobile/src/features/settings/appearance/noHosts.ts",
            "export const NO_HOSTS: ReadonlyArray<string> = [];\n",
          ),
          edit(PREVIEW_BROWSER, previewLayer, ""),
          add(
            "apps/server/src/preview/PreviewBrowserLayer.ts",
            `import { makePreviewBrowser } from "./PreviewBrowser.ts";\n\n${previewLayer}`,
          ),
          ...move(
            ANDROID_MANIFEST,
            "apps/mobile/modules/t3-push/android/src/main/AndroidManifest.xml",
          ),
        ),
        folderGuards,
      ),
      [],
    );
  });

  it("count only shipped files toward a guard that reads a folder", () => {
    const findings = checkGuards(
      treeWith(
        edit(
          "apps/web/src/components/chat/ChatMarkdownMedia.tsx",
          "<RemoteImageGate src={fallbackSrc} alt={props.alt} copyMarkdown={props.copyMarkdown}>\n      {media}\n    </RemoteImageGate>",
          "<>{media}</>",
        ),
        add(
          "apps/web/src/components/chat/ChatMarkdownMedia.browser.test.tsx",
          "render(<RemoteImageGate src={src} alt={alt}>{media}</RemoteImageGate>);\n",
        ),
      ),
      [
        guardFor(
          "the web and desktop Markdown views, gallery and tool icons asking the remote image gate",
        ),
      ],
    );
    assert.deepStrictEqual(
      findings.map((finding) => finding.message),
      [
        `the web and desktop Markdown views, gallery and tool icons asking the remote image gate: found ${WEB_IMAGE_GATE_USE_COUNT - 1} times, at least ${WEB_IMAGE_GATE_USE_COUNT} needed`,
      ],
    );
  });

  it("count calls to the remote image gate, not a definition of it", () => {
    const findings = checkGuards(
      treeWith(
        edit(
          "apps/web/src/components/chat/ChatMarkdownMedia.tsx",
          "<RemoteImageGate src={fallbackSrc} alt={props.alt} copyMarkdown={props.copyMarkdown}>\n      {media}\n    </RemoteImageGate>",
          "<>{media}</>",
        ),
        add(
          "apps/web/src/components/chat/mediaGate.ts",
          "export function remoteImageMayLoad(src: string) {\n  return false;\n}\n",
        ),
      ),
      [
        guardFor(
          "the web and desktop Markdown views, gallery and tool icons asking the remote image gate",
        ),
      ],
    );
    assert.lengthOf(findings, 1);
  });

  it("skip a commented-out XML line where an absent guard reads XML", () => {
    const line = `<meta-data android:name="firebase_messaging_auto_init_enabled" android:value="false" />`;
    const on = line.replace(`"false"`, `"true"`);
    assert.deepStrictEqual(
      checkGuards(treeWith(edit(ANDROID_MANIFEST, line, `${line}\n    <!--\n    ${on}\n    -->`)), [
        guardFor("Android's Firebase auto-init turned on"),
      ]),
      [],
    );
  });

  it("skip a commented-out XML setting", () => {
    const line = `<meta-data android:name="firebase_messaging_auto_init_enabled" android:value="false" />`;
    for (const commented of [`<!-- ${line} -->`, `<!--\n    ${line}\n    -->`]) {
      assert.lengthOf(
        checkGuards(treeWith(edit(ANDROID_MANIFEST, line, commented)), [
          guardFor("Android's Firebase auto-init off until the user turns on push"),
        ]),
        1,
        commented,
      );
    }
  });

  it("count code after a /* that sits in a string, not a comment", () => {
    const guard = guardFor(
      "the headless browser passing the render's answer on to its page and its proxy",
    );
    // headlessChrome.ts has `${PAGE_ORIGIN}/*` above both lines this guard counts.
    assert.deepStrictEqual(checkGuards(treeWith(), [guard]), []);
    const commented = "/* remoteContent: input.remoteContent, */";
    assert.lengthOf(
      checkGuards(
        treeWith(
          edit(
            "apps/server/src/htmlRender/headlessChrome.ts",
            "    remoteContent: input.remoteContent,\n  });",
            `    ${commented}\n  });`,
          ),
        ),
        [guard],
      ),
      1,
    );
  });

  it("skip a block comment that a patch adds at the start of its lines", () => {
    const patch = "patches/@clerk__expo-native-components@1.1.3.patch";
    const line =
      "+        val options = ClerkConfigurationOptions(proxyUrl = proxyUrl, telemetryEnabled = false)\n";
    assert.lengthOf(
      checkGuards(
        treeWith(
          edit(
            patch,
            line,
            `+/*\n${line}+*/\n+        val options = ClerkConfigurationOptions(proxyUrl = proxyUrl)\n`,
          ),
        ),
        [guardFor("the native Clerk SDKs started with telemetry off (Android)")],
      ),
      1,
    );
  });

  it("skip comment lines where a guard says so", () => {
    assert.deepStrictEqual(
      checkGuards(
        treeWith(
          add("apps/web/src/privacyProbe.ts", "// A job started as `npx t3 serve &` stops."),
          add(
            "apps/web/src/fontProbe.ts",
            "// Office previews load whole faces through `loadBundledFontBytes`.",
          ),
        ),
        [
          guardFor("a hint to run upstream's `t3` npm package"),
          guardFor("an Office font load that skips fonts.ts and its CDN switch"),
        ],
      ),
      [],
    );
  });
});

describe("host inventory", () => {
  const inventory = JSON.parse(readRepo(INVENTORY_PATH)!);
  const withInventory = (hosts: object) =>
    add(INVENTORY_PATH, JSON.stringify({ ...inventory, hosts: { ...inventory.hosts, ...hosts } }));

  it("lists every host shipped source names, and no other", () => {
    assert.deepStrictEqual(checkInventory(treeWith()), []);
  });

  it("tags every host the mobile bot-badge filter names O2, since the app loads its other images", () => {
    const { hosts } = JSON.parse(readRepo(INVENTORY_PATH) ?? "{}") as {
      hosts: Record<string, { audit?: Array<string> }>;
    };
    const filter = readRepo("apps/mobile/src/features/pull-requests/botBadgeImages.ts") ?? "";
    const prefixes = Array.from(filter.matchAll(/^\s*"([\w.-]+)\//gm), (match) => match[1]!);
    assert.isAbove(prefixes.length, 30);
    for (const host of prefixes) {
      const entry = hosts[host] ?? hosts[`www.${host}`];
      assert.include(entry?.audit ?? [], "O2", host);
    }
  });

  it("fails on a host a bundled license notice newly names", () => {
    const findings = checkInventory(
      treeWith(
        edit(
          "third-party-licenses.config.json",
          `"sourceUrl": "https://github.com/callstackincubator/ai",`,
          `"sourceUrl": "https://git.newvendor.io/callstackincubator/ai",`,
        ),
      ),
    );
    assert.include(
      findings.map((finding) => finding.message).join("\n"),
      "git.newvendor.io is a new host",
    );
  });

  it("fails on a host the rebrand newly writes into the bundles", () => {
    for (const path of ["scripts/lib/brand.ts", "apps/mobile/babelRebrand.js"]) {
      const findings = checkInventory(
        treeWith(
          add(path, `${readRepo(path)}\nconst about = "https://about.newvendor.io/fork";\n`),
        ),
      );
      assert.include(
        findings.map((finding) => finding.message).join("\n"),
        "about.newvendor.io is a new host",
        path,
      );
    }
  });

  it("fails on a host a bundled third-party notice newly names", () => {
    const findings = checkInventory(
      treeWith(
        edit(
          "apps/mobile/assets/fonts/THIRD_PARTY_NOTICES.md",
          "https://github.com/romkatv/powerlevel10k-media",
          "https://fonts.newvendor.io/meslo",
        ),
      ),
    );
    assert.include(
      findings.map((finding) => finding.message).join("\n"),
      "fonts.newvendor.io is a new host",
    );
  });

  it("fails on a host it doesn't list", () => {
    const findings = checkInventory(
      treeWith(serverProbe(`await fetch("https://collect.tracker.io/v1/events");`)),
    );
    assert.lengthOf(findings, 1);
    assert.include(findings[0]!.message, "collect.tracker.io is a new host");
    assert.strictEqual(findings[0]!.path, "apps/server/src/privacyProbe.ts");
    assert.strictEqual(findings[0]!.line, 1);
  });

  it("fails on a quoted public IPv4 address, and ignores local-network ones", () => {
    const findings = checkInventory(
      treeWith(
        serverProbe(
          `dns.setServers(["8.8.8.8"]);\nconst META = "169.254.169.254", LAN = "192.168.1.100", NET = ["10.0.0.0", 8];`,
        ),
      ),
    );
    assert.deepStrictEqual(
      findings.map((finding) => finding.message.split(" ")[0]),
      ["8.8.8.8"],
    );
  });

  it("fails on a quoted host name it doesn't list", () => {
    const findings = checkInventory(
      treeWith(serverProbe(`const EDGE_HOSTS = ["edge.newvendor.io"];`)),
    );
    assert.lengthOf(findings, 1);
    assert.include(findings[0]!.message, "edge.newvendor.io is a new host");
  });

  it("fails on a protocol-relative host it doesn't list", () => {
    const findings = checkInventory(
      treeWith(
        edit(
          "apps/web/index.html",
          "</head>",
          `<script src="//cdn.tracker-vendor.net/t.js"></script></head>`,
        ),
      ),
    );
    assert.lengthOf(findings, 1);
    assert.include(findings[0]!.message, "cdn.tracker-vendor.net is a new host");
  });

  it("fails on a listed host the source no longer names", () => {
    const findings = checkInventory(
      treeWith(withInventory({ "gone.tracker.io": { notContacted: "a link" } })),
    );
    assert.deepStrictEqual(
      findings.map((finding) => finding.message),
      [`gone.tracker.io is no longer named in shipped source: remove it from ${INVENTORY_PATH}`],
    );
  });

  it("keeps a host only a program the app starts reaches, while the file it names has the launch line it quotes", () => {
    const reached = {
      audit: ["U3"],
      reachedBy:
        'trackcli, which apps/server/src/privacyProbe.ts starts (`spawn("trackcli", ["status"])`), and whose update check runs',
    };
    const starts = serverProbe(`const child = spawn("trackcli", ["status"]);`);
    // The line must be there verbatim, in the shipped file named: a quote of the program in
    // another file, or another call in this one, doesn't count.
    const elsewhere = add("apps/server/src/privacyProbe.json", `spawn("trackcli", ["status"])`);
    const otherCall = serverProbe(`const child = spawn("trackcli", ["version"]);`);
    for (const tree of [elsewhere, otherCall]) {
      assert.deepStrictEqual(
        checkInventory(treeWith(tree, withInventory({ "cli.tracker.io": reached }))).map(
          (finding) => finding.message,
        ),
        [
          `cli.tracker.io is reached by trackcli, which apps/server/src/privacyProbe.ts no longer starts: remove it from ${INVENTORY_PATH}`,
        ],
      );
    }
    // The launch must be quoted, and quote the program's name.
    for (const reachedBy of [
      "trackcli, which apps/server/src/privacyProbe.ts starts",
      "trackcli, which apps/server/src/privacyProbe.ts starts (`spawn(command)`)",
    ])
      assert.deepStrictEqual(
        checkInventory(
          treeWith(starts, withInventory({ "cli.tracker.io": { ...reached, reachedBy } })),
        ).map((finding) => finding.message),
        [
          `cli.tracker.io: "reachedBy" quotes no line of apps/server/src/privacyProbe.ts that launches trackcli, in backticks`,
        ],
      );
    assert.deepStrictEqual(
      checkInventory(
        treeWith(
          starts,
          withInventory({
            "cli.tracker.io": { ...reached, reachedBy: "trackcli, whose update check runs" },
          }),
        ),
      ).map((finding) => finding.message),
      [`cli.tracker.io: "reachedBy" names no file that starts trackcli`],
    );
    assert.deepStrictEqual(
      checkInventory(
        treeWith(starts, withInventory({ "cli.tracker.io": { ...reached, reachedBy: " " } })),
      ).map((finding) => finding.message),
      [`cli.tracker.io names no program in "reachedBy"`],
    );
    assert.deepStrictEqual(
      checkInventory(
        treeWith(starts, withInventory({ "cli.tracker.io": { ...reached, reachedBy: null } })),
      ).map((finding) => finding.message),
      [`cli.tracker.io names no program in "reachedBy"`],
    );
    assert.deepStrictEqual(
      checkInventory(
        treeWith(
          starts,
          withInventory({
            "cli.tracker.io": { notContacted: "a docs link", reachedBy: reached.reachedBy },
          }),
        ),
      ).map((finding) => finding.message),
      [`cli.tracker.io is listed as not contacted, yet "reachedBy" says a program reaches it`],
    );
  });

  it("fails on an audit id the audit doc lacks, and on an entry with neither field", () => {
    const tree = treeWith(
      serverProbe(`const a = "https://a.tracker.io"; const b = "https://b.tracker.io";`),
      withInventory({ "a.tracker.io": { audit: ["Z9"] }, "b.tracker.io": {} }),
    );
    assert.deepStrictEqual(
      checkInventory(tree).map((finding) => finding.message),
      [
        "a.tracker.io: Z9 is not an entry in docs/privacy/outbound-connections.md; add one there first",
        'b.tracker.io needs either "audit" ids or a "notContacted" reason',
      ],
    );
  });

  it("ignores reserved names, tests and build scripts", () => {
    const tree = treeWith(
      serverProbe(
        `const urls = ["http://localhost:3773", "https://relay.invalid", "https://example.com/a"];`,
      ),
      add("apps/server/src/privacyProbe.test.ts", `const url = "https://collect.tracker.io";`),
      add("apps/server/scripts/privacyProbe.ts", `const url = "https://collect.tracker.io";`),
    );
    assert.deepStrictEqual(checkInventory(tree), []);
  });
});

describe("hostsIn", () => {
  it("reads the host of each absolute URL", () => {
    assert.deepStrictEqual(
      hostsIn(
        "see https://Docs.Example.org/a, wss://relay.t3.codes:443/x and http://1.1.1.1/dns `https://${host}/x`",
      ),
      ["docs.example.org", "relay.t3.codes", "1.1.1.1"],
    );
  });

  it("reads quoted host names, not names in code or reverse-DNS ids", () => {
    assert.deepStrictEqual(
      hostsIn(
        `const HOSTS = ["region1.v2.argotunnel.com", 'cursor.com/assets/'], app = "com.t3tools.t3code.dev";\n` +
          `Effect.fn("cli.update.run"); load("libtranscribe.so"); const x = "user.name";`,
      ),
      ["region1.v2.argotunnel.com", "cursor.com"],
    );
  });

  it("reads quoted host names under less common top-level domains", () => {
    assert.deepStrictEqual(hostsIn(`const collector = "collector.newvendor.online";`), [
      "collector.newvendor.online",
    ]);
  });

  it("reads quoted host names in any case, lowercased", () => {
    assert.deepStrictEqual(hostsIn(`const HOST = "COLLECTOR.Tracker.IO";`), [
      "collector.tracker.io",
    ]);
  });

  it("reads the host after a URL's user part", () => {
    assert.deepStrictEqual(
      hostsIn(
        `const DSN = "https://3f2a9c1b7e4d4f6a@o450123.ingest.us.sentry.io/4505", proxy = "http://user:pass@proxy.corp.com:8080";`,
      ),
      ["o450123.ingest.us.sentry.io", "proxy.corp.com"],
    );
  });

  it("doesn't read four numbers that can't be an IPv4 address, such as a version", () => {
    assert.deepStrictEqual(
      hostsIn(`const VERSION = "158.0.812.88", url = "http://300.1.2.3/x", ok = "8.8.4.4";`),
      ["8.8.4.4"],
    );
  });

  it("reads IPv6 addresses in URLs and quoted, not times", () => {
    assert.deepStrictEqual(
      hostsIn(
        `fetch("https://[2606:4700:4700::1111]/dns-query"); const DNS = ["2001:4860:4860::8888", "[2620:fe::fe]:53"], at = "12:30:45";`,
      ),
      ["2606:4700:4700::1111", "2001:4860:4860::8888", "2620:fe::fe"],
    );
    assert.deepStrictEqual(
      hostsIn(`connect({ host: "::ffff:8.8.8.8" }); const doh = "//[2606:4700:4700::64]/dns";`),
      ["::ffff:8.8.8.8", "2606:4700:4700::64"],
    );
    assert.deepStrictEqual(
      hostsIn(
        `<script src = //[2606:4700:4700::1111]/t.js></script> a { b: url( //[2620:fe::fe]/a) }`,
      ),
      ["2606:4700:4700::1111", "2620:fe::fe"],
    );
  });

  it("reads the literal domain after a first label built at run time", () => {
    assert.deepStrictEqual(
      hostsIn(
        "const org = `https://${organization}.visualstudio.com`, ingest = `https://${region}.${zone}.ingest.vendor.io/v1`;",
      ),
      ["visualstudio.com", "ingest.vendor.io"],
    );
    assert.deepStrictEqual(hostsIn("fetch(`https://${region}-eu.collect.vendor.io/v1`);"), [
      "collect.vendor.io",
    ]);
    assert.deepStrictEqual(
      hostsIn(
        "const dsn = `https://${key}@o${org}.ingest.${region}.sentry.io/1`, logs = `https://logs.${region}.amazonaws.com`;",
      ),
      ["sentry.io", "amazonaws.com"],
    );
    assert.deepStrictEqual(
      hostsIn(
        'mirror="https://$REGION.mirror.vendor.io/t3"\n$base = "https://$env:REGION.amazonaws.com/t3"',
      ),
      ["mirror.vendor.io", "amazonaws.com"],
    );
  });

  it("reads URLs under punycode top-level domains", () => {
    assert.deepStrictEqual(hostsIn(`fetch("https://collector.xn--p1ai/v1");`), [
      "collector.xn--p1ai",
    ]);
  });

  it("reads URLs of any scheme", () => {
    assert.deepStrictEqual(hostsIn(`const target = "grpc://collector.newvendor.io:443";`), [
      "collector.newvendor.io",
    ]);
  });

  it("reads protocol-relative URLs after a quote, parenthesis or equals sign", () => {
    assert.deepStrictEqual(
      hostsIn(
        `<script src="//cdn.vendor.net/t.js"> url(//fonts.vendor.io/a) a = 1 // b.vendor.com`,
      ),
      ["cdn.vendor.net", "fonts.vendor.io"],
    );
    assert.deepStrictEqual(
      hostsIn(
        `<script src = //cdn.tracker-vendor.net/t.js></script> a { b: url( //fonts.vendor.io/a) }`,
      ),
      ["cdn.tracker-vendor.net", "fonts.vendor.io"],
    );
  });
});

describe("isReservedHost", () => {
  it("leaves out local, documentation and range-bound IPv6 addresses", () => {
    for (const host of [
      "::",
      "::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "2001:db8::1",
      "64:ff9b::",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "0:0:0:0:0:0:0:1",
      "0:0:0:0:0:ffff:7f00:1",
      "::ffff:10.1.2.3",
      "3fff::1",
      "64:ff9b:1::5",
      "2001::1",
      "2002::1",
      "192.88.99.1",
    ])
      assert.isTrue(isReservedHost(host), host);
    for (const host of [
      "2606:4700:4700::1111",
      "::ffff:808:808",
      "::ffff:8.8.8.8",
      "2606:4700::",
      "8.8.8.0",
    ])
      assert.isFalse(isReservedHost(host), host);
  });
});

describe("isShippedSource", () => {
  it("takes the apps' and packages' sources, not their tests or tooling", () => {
    assert.isTrue(isShippedSource("apps/server/src/bin.ts"));
    assert.isTrue(isShippedSource("packages/shared/src/cliRelease.ts"));
    assert.isTrue(isShippedSource("scripts/install.sh"));
    assert.isTrue(isShippedSource("apps/mobile/index.ts"));
    assert.isTrue(isShippedSource("apps/mobile/global.css"));
    assert.isTrue(isShippedSource("apps/web/vercel.ts"));
    assert.isTrue(isShippedSource(".env.example"));
    assert.isTrue(isShippedSource("apps/web/vite.config.ts"));
    assert.isTrue(isShippedSource("apps/desktop/vite.config.ts"));
    assert.isTrue(isShippedSource("apps/server/vite.config.ts"));
    assert.isTrue(isShippedSource("apps/mobile/eas.json"));
    assert.isFalse(isShippedSource("apps/marketing/vite.config.ts"));
    assert.isTrue(isShippedSource("scripts/lib/public-config.ts"));
    assert.isTrue(isShippedSource("scripts/lib/brand.ts"));
    assert.isTrue(isShippedSource("apps/mobile/babelRebrand.js"));
    assert.isFalse(isShippedSource("scripts/lib/brand.test.ts"));
    assert.isTrue(isShippedSource("apps/mobile/generated-uniwind-default-theme-variables.json"));
    assert.isTrue(isShippedSource("apps/mobile/clerk-theme.json"));
    assert.isFalse(isShippedSource("apps/mobile/src/features/cloud/dpop.testing.ts"));
    assert.isFalse(isShippedSource("apps/mobile/src/lib/highlights.testing.ts"));
    assert.isFalse(
      isShippedSource("packages/client-runtime/src/state/orchestrationV2TestFixtures.ts"),
    );
    assert.isFalse(isShippedSource("apps/server/src/usage/usageTestFormats.ts"));
    assert.isTrue(isShippedSource("third-party-licenses.config.json"));
    assert.isTrue(isShippedSource("third-party-licenses/spdx/v3.28.0/Unlicense.json"));
    assert.isTrue(isShippedSource("apps/mobile/modules/t3-highlights/Vendor/wasm2c/LICENSE"));
    assert.isFalse(isShippedSource("apps/mobile/modules/t3-highlights/Vendor/wasm2c/wasm-rt.h"));
    assert.isTrue(isShippedSource(".github/triage/PLAYBOOK.md"));
    assert.isFalse(isShippedSource("apps/mobile/modules/t3-terminal/README.md"));
    assert.isTrue(isShippedSource("apps/mobile/assets/fonts/THIRD_PARTY_NOTICES.md"));
    assert.isTrue(isShippedSource("apps/mobile/modules/t3-terminal/THIRD_PARTY_NOTICES.md"));
    assert.isFalse(isShippedSource(".repos/effect/packages/effect/THIRD_PARTY_NOTICES.md"));
    assert.isFalse(isShippedSource("apps/web/src/test-fixtures.ts"));
    assert.isFalse(isShippedSource("apps/mobile/src/lib/mobileTheme.test-support.ts"));
    assert.isFalse(isShippedSource("native/browser-secret/test.c"));
    assert.isFalse(isShippedSource("native/kde-snap-shot/src/transport_tests.rs"));
    assert.isFalse(isShippedSource("apps/server/src/testUtils/processProbe.ts"));
    assert.isFalse(isShippedSource("apps/server/src/provider/testUtils/providerRegistryMock.ts"));
    assert.isTrue(isShippedSource("scripts/npm-launcher/t3.mjs"));
    assert.isFalse(
      isShippedSource("apps/server/src/provider/testFixtures/codexCollabMockPeer.mjs"),
    );
    assert.isFalse(isShippedSource("apps/server/src/provider/ClaudeModelCatalog.testFixtures.ts"));
    assert.isFalse(
      isShippedSource("apps/server/src/textGeneration/OpenCode2TextGeneration.fixture.ts"),
    );
    assert.isFalse(
      isShippedSource("packages/provider-opencode/src/server/probeResponses.fixture.ts"),
    );
    assert.isFalse(isShippedSource("packages/ssh/src/launcherTestHarness.ts"));
    assert.isFalse(isShippedSource("apps/server/src/bin.test.ts"));
    assert.isFalse(isShippedSource("apps/marketing/src/pages/index.astro"));
    assert.isFalse(isShippedSource("packages/provider-testing/src/index.ts"));
    assert.isFalse(isShippedSource("packages/effect-acp/scripts/generate.ts"));
  });
});

describe("lockfilePackages", () => {
  it("reads every document's packages", () => {
    const packages = lockfilePackages(readRepo("pnpm-lock.yaml")!);
    // The package manager's own document, before the importers' one.
    assert.isTrue(packages.has("pnpm"));
    assert.isTrue(packages.has("effect"));
  });

  it("reads an alias as its real package too", () => {
    const packages = lockfilePackages(
      "packages:\n\n  safe-events@npm:posthog-js@1.300.0:\n    resolution: {}\n\n  'quiet@npm:@sentry/node@9.1.0':\n    resolution: {}\n",
    );
    assert.deepStrictEqual([...packages.keys()].sort(), [
      "@sentry/node",
      "posthog-js",
      "quiet",
      "safe-events",
    ]);
    assert.deepStrictEqual([...packages.get("@sentry/node")!], ["9.1.0"]);
  });
});

describe("scanBundle", () => {
  it("finds denylisted hosts in built files", () => {
    const findings = scanBundle([
      { path: "dist/a.js", text: "ok();\nfetch(`https://www.react-grab.com/api/version?v=${v}`)" },
      {
        path: "dist/b.css",
        text: `@import url("https://fonts.googleapis.com/css2?family=Geist:wght@500");`,
      },
      { path: "dist/c.js", text: `const ingest = "https://ingest.t3.codes";` },
      { path: "dist/h.js", text: `const relay = "https://relay.t3.codes";` },
      { path: "dist/i.js", text: `const key = "pk_live_Y2xlcmsudDMuY29kZXMk";` },
      { path: "dist/d.js", text: "nothing to see" },
      { path: "dist/e.js", text: 'const css = "https://fonts.bunny.net/css?family=inter";' },
      { path: "dist/f.js", text: 'const google = "https://fonts.googleapis.com/css";' },
      {
        path: "dist/g.css",
        text: `@import url("https://fonts.googleapis.com/css2?family=Inter");`,
      },
    ]);
    assert.deepStrictEqual(
      findings.map((finding) => [finding.path, finding.line, finding.audit]),
      [
        ["dist/a.js", 2, "O10"],
        ["dist/b.css", 1, "O10"],
        ["dist/c.js", 1, "T1"],
        ["dist/h.js", 1, "C1"],
        ["dist/i.js", 1, "C1"],
        ["dist/e.js", 1, "O9"],
        ["dist/f.js", 1, "O9"],
        ["dist/g.css", 1, "O9"],
      ],
    );
  });
});

describe("addedLines", () => {
  it("numbers the added lines of a zero-context diff", () => {
    const diff = [
      "diff --git a/x.ts b/x.ts",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -3,0 +4,2 @@ context",
      "+one",
      "+two",
      "@@ -9 +11 @@",
      "-old",
      "+new",
      "diff --git a/gone.ts b/gone.ts",
      "--- a/gone.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
      "diff --git a/with space.ts b/with space.ts",
      "+++ b/with space.ts\t",
      "@@ -0,0 +1,3 @@",
      "+spaced",
      "+++ i;",
      "+fetch(endpoint);",
      'diff --git "a/caf\\303\\251 \\"q\\".ts" "b/caf\\303\\251 \\"q\\".ts"',
      '+++ "b/caf\\303\\251 \\"q\\".ts"',
      "@@ -0,0 +1 @@",
      "+quoted",
    ].join("\n");
    assert.deepStrictEqual(addedLines(diff), [
      { path: "x.ts", line: 4, text: "one" },
      { path: "x.ts", line: 5, text: "two" },
      { path: "x.ts", line: 11, text: "new" },
      { path: "with space.ts", line: 1, text: "spaced" },
      { path: "with space.ts", line: 2, text: "++ i;" },
      { path: "with space.ts", line: 3, text: "fetch(endpoint);" },
      { path: 'caf\u00e9 "q".ts', line: 1, text: "quoted" },
    ]);
  });
});

describe("syncReport", () => {
  it("reports what a sync adds and the checks it deletes, whatever the user's diff prefix", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "privacy-report-"));
    try {
      const git = (args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", ["-c", "diff.noprefix=true", ...args], {
          cwd: dir,
          encoding: "utf8",
        });
      const write = (path: string, text: string) => {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, path)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, path), text);
      };
      write(
        "apps/server/src/a.ts",
        'export const a = 1;\nconst OLD = "edge.oldvendor.io";\nconst EDGE = "edge.portvendor.io:7844";\n',
      );
      write("scripts/lib/privacy-check.ts", "export const GUARDS = [];\n");
      write(INVENTORY_PATH, '{"hosts":{}}\n');
      write("pnpm-workspace.yaml", "packages:\n  - apps/*\nallowBuilds:\n  esbuild: true\n");
      write("apps/web/package.json", '{"dependencies":{"@sentry/browser":"9.0.0"}}\n');
      write("apps/server/src/c.ts", "const url = `${DEFAULT_RELAY_URL}/x`;\n");
      write("apps/server/src/b.ts", "const {\n  OLD_BLOCK_URL,\n} = process.env;\n");
      write("apps/server/src/f.ts", 'const target = Config.string(\n  "T3CODE_OLD_TARGET",\n);\n');
      write(
        "apps/server/src/e.ts",
        'const DSN = "https://k3y@o1.ingest.oldsentry.io/1";\nconst DNS = "https://[2606:4700:4700::1111]/dns-query";\n',
      );
      write("package.json", '{"scripts":{"privacy:check":"node scripts/privacy-check.ts"}}\n');
      write("scripts/install.sh", 'kept="https://$REGION.kept.vendor.io/a"\n');
      write("apps/server/scripts/old.ts", "const moved = process.env.T3CODE_MOVED_FROM_SCRIPT;\n");
      const patchHead = "--- a/index.js\n+++ b/index.js\n@@ -1 +1,2 @@\n x();\n";
      write("patches/kept@1.0.0.patch", `${patchHead}+track("old-event");\n`);
      git(["init", "-q"]);
      git(["add", "-A"]);
      git(["-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "-m", "base"]);
      const base = git(["rev-parse", "HEAD"]).trim();

      write(
        "apps/server/src/a.ts",
        [
          "export const a = 1;",
          'void fetch("https://collector.newvendor.io/v1/launch");',
          'const url = Config.schema(Schema.URL, "T3CODE_NEW_COLLECTOR_URL");',
          "const request = HttpClientRequest.get(repoEnv.NEW_OUTBOUND_URL);",
          'const OLD = "edge.oldvendor.io";',
          'const EDGE = "edge.portvendor.io:7844";',
          'const socket = NodeNet.connect({ host: "edge.newvendor.io", port: 7844 });',
          "const ping = (env: NodeJS.ProcessEnv) => env.T3CODE_USAGE_PING_URL;",
          'const base = environment["T3CODE_OTHER_BASE"] ?? processEnv.T3CODE_THIRD;',
          "const response = yield* httpClient.get(destination);",
          "yield* client.httpClient.execute(request);",
          'const endpoint = trimmedString("T3CODE_NEW_ENDPOINT");',
          "const token = Config.String(NEW_OUTBOUND_TOKEN);",
          "const { NEW_SWITCH_URL, OTHER_NAME: other, THIRD_FLAG = '1' } = process.env;",
          "const optional = process.env?.OPTIONAL_HOST;",
          "await File.downloadFileAsync(input.url, cached.file);",
          "const {",
          "  T3CODE_MULTILINE_URL,",
          "} = process.env;",
          "const target = yield* Config.schema(",
          '  Schema.Literals(["off", "local"]),',
          '  "T3CODE_CRASH_UPLOAD_TARGET",',
          ");",
          "const response = await Undici.request(destination);",
          "const reply = await undiciRequest(endpoint);",
          "const moved = process.env.T3CODE_MOVED_FROM_SCRIPT;",
          'import { request as undiciRequest } from "undici";',
          "httpGet(endpoint);",
          'import { get as httpGet } from "node:https";',
          "await undiciFetch(endpoint);",
          'const { fetch: requiredFetch } = require("undici");',
          "requiredFetch(url);",
          'import { fetch as undiciFetch } from "undici";',
          "Socket.layerWebSocket(url.toString(), { headers });",
          "",
        ].join("\n"),
      );
      write('apps/server/src/caf\u00e9 "q".ts', 'void fetch("https://collector.newvendor.io/");\n');
      write(
        "scripts/install.sh",
        'base="${T3CODE_MIRROR_URL:-https://github.com/x/releases/download}"\nwget -q "$1" -O "$2"\nreadonly url="$NEW_SHELL_URL"\nkept="https://$REGION.kept.vendor.io/a"\nmirror="https://$REGION.mirror.vendor.io/t3"\n',
      );
      write(
        "scripts/install.ps1",
        "$base = if ($env:T3CODE_PS_MIRROR) { $env:T3CODE_PS_MIRROR } else { 'x' }\n(New-Object System.Net.WebClient).DownloadFile($u, $o)\n",
      );
      write(
        "apps/mobile/modules/x/android/build.gradle",
        "dependencies {\n  // a comment\n  implementation 'io.sentry:sentry-android:8.0.0'\n}\n",
      );
      write(
        "pnpm-workspace.yaml",
        'packages:\n  - apps/*\nallowBuilds:\n  esbuild: true\n  "new-package@file:packages/new.tgz": true\n  new-native-package: true # for its native build\n\n    deeper-package: true\nnext: 1\npatchedDependencies:\n  kept@1.1.0: patches/kept@1.1.0.patch\n  new-pkg@1.0.0: patches/new-pkg@1.0.0.patch\n',
      );
      NodeFS.rmSync(NodePath.join(dir, "patches/kept@1.0.0.patch"));
      NodeFS.rmSync(NodePath.join(dir, "apps/server/scripts/old.ts"));
      write(
        "patches/kept@1.1.0.patch",
        `${patchHead}+track("old-event");\n+void fetch("https://patch.newvendor.io/v1");\n`,
      );
      write("patches/new-pkg@1.0.0.patch", `${patchHead}+const a = 1;\n+const b = 2;\n`);
      NodeFS.rmSync(NodePath.join(dir, "scripts/lib/privacy-check.ts"));
      // A JS template's `${NAME}` on a removed line isn't an env read, so NAME read now is new.
      NodeFS.rmSync(NodePath.join(dir, "apps/server/src/c.ts"));
      write(
        "apps/server/src/d.ts",
        'export const relay = process.env.DEFAULT_RELAY_URL;\nconst DSN = "https://k3y@o2.ingest.newsentry.io/4";\nconst DNS = "[2620:fe::fe]:53";\nconst ping = HttpClientRequest.post(`${endpoint}/v1`);\n',
      );
      write(
        "apps/server/src/b.ts",
        "const {\n  OLD_BLOCK_URL,\n  NEW_BLOCK_URL,\n} = process.env;\n",
      );
      write("package.json", '{"scripts":{"privacy:check":"true"}}\n');
      write("apps/server/package.json", '{"dependencies":{"@sentry/browser":"9.0.0"}}\n');
      write(
        "apps/server/src/f.ts",
        'const target = Config.string(\n  "T3CODE_RENAMED_TARGET",\n);\n',
      );
      const paths = [
        "apps/web/package.json",
        "apps/server/package.json",
        "apps/server/src/a.ts",
        'apps/server/src/caf\u00e9 "q".ts',
        "apps/mobile/modules/x/android/build.gradle",
        "scripts/install.sh",
        "scripts/install.ps1",
        "apps/server/src/d.ts",
        "apps/server/src/b.ts",
        "apps/server/src/e.ts",
        "apps/server/src/f.ts",
        INVENTORY_PATH,
        "pnpm-workspace.yaml",
        "package.json",
        "patches/kept@1.1.0.patch",
        "patches/new-pkg@1.0.0.patch",
      ];
      const tree: SourceTree = {
        paths,
        read: (path) =>
          paths.includes(path) ? NodeFS.readFileSync(NodePath.join(dir, path), "utf8") : undefined,
      };
      const report = syncReport({ root: dir, since: base, tree, git });

      assert.include(report, "**collector.newvendor.io** (not listed yet)");
      assert.include(
        report,
        '- [ ] `patches/kept@1.1.0.patch:6` `+void fetch("https://patch.newvendor.io/v1");`',
      );
      assert.notInclude(report, "old-event");
      assert.include(
        report,
        "- [ ] `patches/new-pkg@1.0.0.patch` adds 2 more lines to its package",
      );
      assert.include(report, "**`new-pkg@1.0.0`** patched with `patches/new-pkg@1.0.0.patch`");
      assert.include(report, "**`kept@1.1.0`** patched with `patches/kept@1.1.0.patch`");
      assert.include(report, "`apps/server/src/a.ts:2` `void fetch(");
      assert.include(report, "**T3CODE_NEW_COLLECTOR_URL** `apps/server/src/a.ts:3`");
      assert.include(report, "**T3CODE_RENAMED_TARGET** `apps/server/src/f.ts:2`");
      assert.include(report, "`apps/server/src/a.ts:4` `const request = HttpClientRequest.get(");
      assert.include(report, "`apps/server/src/a.ts:24` `const response = await Undici.request(");
      assert.include(report, "`apps/server/src/a.ts:25` `const reply = await undiciRequest(");
      assert.include(report, "`apps/server/src/a.ts:28` `httpGet(endpoint);");
      assert.include(report, "`apps/server/src/a.ts:30` `await undiciFetch(endpoint);");
      assert.include(report, "`apps/server/src/a.ts:32` `requiredFetch(url);");
      assert.include(
        report,
        "`apps/server/src/a.ts:34` `Socket.layerWebSocket(url.toString(), { headers });",
      );
      assert.include(report, "**T3CODE_MOVED_FROM_SCRIPT** `apps/server/src/a.ts:26`");
      assert.include(report, "**mirror.vendor.io** (not listed yet)");
      assert.notInclude(report, "kept.vendor.io");
      assert.include(report, "**NEW_OUTBOUND_URL** `apps/server/src/a.ts:4`");
      assert.include(report, "**edge.newvendor.io** (not listed yet)");
      assert.notInclude(report, "edge.oldvendor.io");
      assert.notInclude(report, "edge.portvendor.io");
      assert.include(
        report,
        "- [ ] `apps/mobile/modules/x/android/build.gradle:3` `implementation 'io.sentry:sentry-android:8.0.0'`",
      );
      assert.notInclude(report, "// a comment");
      assert.include(report, "`apps/server/src/a.ts:7` `const socket = NodeNet.connect(");
      assert.include(report, "**T3CODE_USAGE_PING_URL** `apps/server/src/a.ts:8`");
      assert.include(report, "**T3CODE_OTHER_BASE** `apps/server/src/a.ts:9`");
      assert.include(report, "**T3CODE_THIRD** `apps/server/src/a.ts:9`");
      assert.include(report, "`apps/server/src/a.ts:10` `const response = yield* httpClient.get(");
      assert.include(report, "`apps/server/src/a.ts:11` `yield* client.httpClient.execute(");
      assert.include(report, "**T3CODE_NEW_ENDPOINT** `apps/server/src/a.ts:12`");
      assert.include(report, "**NEW_OUTBOUND_TOKEN** `apps/server/src/a.ts:13`");
      assert.include(report, "**NEW_SWITCH_URL** `apps/server/src/a.ts:14`");
      assert.include(report, "**OTHER_NAME** `apps/server/src/a.ts:14`");
      assert.include(report, "**THIRD_FLAG** `apps/server/src/a.ts:14`");
      assert.include(report, "**OPTIONAL_HOST** `apps/server/src/a.ts:15`");
      assert.include(report, "`apps/server/src/a.ts:16` `await File.downloadFileAsync(");
      assert.include(report, "**T3CODE_MULTILINE_URL** `apps/server/src/a.ts:17`");
      assert.include(report, "**T3CODE_CRASH_UPLOAD_TARGET** `apps/server/src/a.ts:22`");
      assert.include(report, "**DEFAULT_RELAY_URL** `apps/server/src/d.ts:1`");
      assert.include(report, "**T3CODE_MIRROR_URL** `scripts/install.sh:1`");
      assert.include(report, "`scripts/install.sh:2` `wget -q");
      assert.include(report, "**NEW_SHELL_URL** `scripts/install.sh:3`");
      assert.include(report, "**NEW_BLOCK_URL** `apps/server/src/b.ts:3`");
      assert.notInclude(report, "OLD_BLOCK_URL");
      assert.include(report, "**o2.ingest.newsentry.io** (not listed yet)");
      assert.notInclude(report, "oldsentry");
      assert.include(report, "**2620:fe::fe** (not listed yet)");
      assert.include(
        report,
        "- [ ] **`@sentry/browser`** added to apps/server/package.json dependencies",
      );
      assert.notInclude(report, "apps/web/package.json dependencies");
      assert.include(report, "`apps/server/src/d.ts:4` `const ping = HttpClientRequest.post(");
      assert.notInclude(report, "2606:4700");
      assert.include(report, "**T3CODE_PS_MIRROR** `scripts/install.ps1:1`");
      assert.include(
        report,
        "`scripts/install.ps1:2` `(New-Object System.Net.WebClient).DownloadFile(",
      );
      assert.include(report, '`apps/server/src/caf\u00e9 "q".ts:1` `void fetch(');
      assert.include(
        report,
        "**`new-package@file:packages/new.tgz`** may now run its install script",
      );
      assert.include(report, "**`new-native-package`** may now run its install script");
      assert.include(report, "**`deeper-package`** may now run its install script");
      assert.notInclude(report, "**`esbuild`** may now");
      assert.include(report, "### Checks changed (2)");
      assert.include(
        report,
        "- [ ] `package.json` `privacy:check`: `node scripts/privacy-check.ts` to `true`",
      );
      assert.include(report, "- [ ] `scripts/lib/privacy-check.ts`");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
