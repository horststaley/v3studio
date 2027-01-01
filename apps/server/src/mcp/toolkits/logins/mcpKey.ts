import type {
  McpHttpTransport,
  McpServerName,
  McpServerProjectOverride,
  McpServerVariable,
} from "@t3tools/contracts/agentTools";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Settings from "../../../serverSettings.ts";

const AUTHORIZATION = "Authorization";

/** An MCP server a stored key may go to: whose settings have it, and the site its address is on. */
export interface KeyServer {
  readonly scope: "all" | "project";
  readonly entry: McpServerProjectOverride;
  readonly transport: McpHttpTransport;
  readonly site: string;
}

/** The server by that name as this project's agents have it, or why no key can go to it. */
export const keyServer = (
  settings: ServerSettings,
  projectId: ProjectId,
  name: McpServerName,
): KeyServer | string => {
  const own = settings.projectSettingsOverrides[projectId]?.mcpServers ?? {};
  const mine = Object.hasOwn(own, name) ? own[name] : undefined;
  const shared = Object.hasOwn(settings.mcpServers, name) ? settings.mcpServers[name] : undefined;
  const scope = mine?.transport === undefined ? "all" : "project";
  const entry = scope === "project" ? mine : shared;
  const transport = entry?.transport;
  if (entry === undefined || transport === undefined) {
    return `No MCP server is called ${name}. Add it with t3_mcp_server_update first, without the key.`;
  }
  if (transport.type !== "http") return `${name} has no web address, so no stored key goes to it.`;
  // A reference in the address could send the key anywhere its variable says.
  if (transport.url.includes("$") || !URL.canParse(transport.url)) {
    return `The address of ${name} isn't written out in full.`;
  }
  const url = new URL(transport.url);
  if (url.protocol !== "https:") return `The address of ${name} isn't https.`;
  if (url.username !== "" || url.password !== "") {
    return `The address of ${name} has a user name or password in it.`;
  }
  return { scope, entry, transport, site: url.host };
};

/** Saved values go back marked as kept: this process sends no secret but the new one. */
const kept = (variable: McpServerVariable): McpServerVariable =>
  variable.sensitive
    ? { name: variable.name, value: "", sensitive: true, valueRedacted: true }
    : variable;

const withKey = (
  transport: McpHttpTransport,
  header: string,
  key: Redacted.Redacted,
): McpHttpTransport => {
  const bearer = header.toLowerCase() === AUTHORIZATION.toLowerCase() ? "Bearer " : "";
  const clientSecret = transport.oauth?.clientSecret;
  return {
    ...transport,
    headers: [
      ...transport.headers
        .filter(({ name }) => name.toLowerCase() !== header.toLowerCase())
        .map(kept),
      { name: header, value: bearer + Redacted.value(key), sensitive: true },
    ],
    ...(transport.oauth === undefined || clientSecret?.sensitive !== true
      ? {}
      : {
          oauth: {
            ...transport.oauth,
            clientSecret: { value: "", sensitive: true, valueRedacted: true },
          },
        }),
  };
};

export const DEFAULT_HEADER = AUTHORIZATION;

/** Saves the key as the server's header. The whole entry is written, its checked address too. */
export const saveKey = Effect.fn("logins.saveKey")(function* (
  server: KeyServer,
  input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly name: McpServerName;
    readonly header: string;
    readonly key: Redacted.Redacted;
  },
) {
  const settings = yield* Settings.ServerSettingsService;
  const signIn = yield* McpSignIn.McpSignIn;
  const transport = withKey(server.transport, input.header, input.key);
  const notKept = () =>
    Effect.fail(
      new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `The settings of ${input.name} couldn't be saved.`,
      }),
    );
  yield* (
    server.scope === "project"
      ? settings.updateProjectMcpServer(input.projectId, input.name, { ...server.entry, transport })
      : signIn.saveServer({
          threadId: input.threadId,
          name: input.name,
          config: { enabled: server.entry.enabled, transport },
        })
  ).pipe(
    // Never the error's own words or cause: they could quote what was to be saved.
    Effect.catchTags({ ServerSettingsError: notKept, ProviderMcpSignInError: notKept }),
  );
});
