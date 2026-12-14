// oxlint-disable effecttsgo/node-builtin-import -- Build bootstrap reads optional root env files before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

type Environment = Readonly<Record<string, string | undefined>>;

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");

// V3 Studio has no T3 Connect: no build gets a relay URL or a Clerk setting, from the environment or a .env file.
// They also leave this process's environment, which tools such as Expo fill from .env files themselves.
const CONNECT_SETTING = /^((VITE_)?T3CODE_RELAY_URL|(T3CODE|VITE|EXPO_PUBLIC)_CLERK_\w+)$/;

export function loadRepoEnv({
  baseEnv = process.env,
  repoRoot = REPO_ROOT,
}: {
  readonly baseEnv?: Environment;
  readonly repoRoot?: string;
} = {}): Record<string, string | undefined> {
  for (const name of Object.keys(process.env)) {
    if (CONNECT_SETTING.test(name)) delete process.env[name];
  }
  const rootEnv = readEnvFile(NodePath.join(repoRoot, ".env"));
  const localEnv = readEnvFile(NodePath.join(repoRoot, ".env.local"));
  return Object.fromEntries(
    Object.entries({ ...rootEnv, ...localEnv, ...baseEnv }).filter(
      ([name]) => !CONNECT_SETTING.test(name),
    ),
  );
}

function readEnvFile(path: string): Record<string, string | undefined> {
  return NodeFS.existsSync(path) ? NodeUtil.parseEnv(NodeFS.readFileSync(path, "utf8")) : {};
}
