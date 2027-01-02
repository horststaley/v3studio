#!/usr/bin/env node
// Stands in for Claude Code in `wholeServer.test.ts`: on its first message it asks the owner to save a
// login with the server's own tool, and replies with all that it heard.
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("2.1.357 (Claude Code)\n");
  process.exit(0);
}

const ANSWERS = {
  initialize: {
    commands: [],
    agents: [],
    models: [],
    output_style: "default",
    available_output_styles: ["default"],
    account: { tokenSource: "none", apiProvider: "firstParty" },
  },
  get_settings: { effective: {}, sources: [] },
  mcp_set_servers: { added: [], removed: [], errors: {} },
  get_usage: { session: {}, rate_limits_available: false, rate_limits: null },
};
const SAVE = {
  save: { name: "Seed shop", sites: ["seeds.example.com"], userName: "ana@example.com" },
  reason: "A new account, to order the seeds.",
};

const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const servers = Promise.withResolvers();

const askForLogin = async () => {
  const { url, headers } = Object.values(await servers.promise)[0];
  let session = {};
  const post = async (method, params, id) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        ...session,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id }),
    });
    const given = response.headers.get("mcp-session-id");
    if (given !== null) session = { "mcp-session-id": given };
    return response.text();
  };
  const clientInfo = { name: "asking-agent", version: "1" };
  await post("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo }, 0);
  await post("notifications/initialized");
  return post("tools/call", { name: "t3_logins", arguments: SAVE }, 1);
};

NodeReadline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    const { request, request_id } = message;
    if (request.subtype === "mcp_set_servers") servers.resolve(request.servers);
    const response = ANSWERS[request.subtype];
    say({
      type: "control_response",
      response:
        response === undefined
          ? { subtype: "error", request_id, error: "Not answered here." }
          : { subtype: "success", request_id, response },
    });
    return;
  }
  if (message.type !== "user") return;
  const named = process.argv.find((arg) => arg.startsWith("--session-id="));
  const session_id = named?.replace("--session-id=", "") ?? NodeCrypto.randomUUID();
  say({ type: "system", subtype: "init", session_id, uuid: NodeCrypto.randomUUID() });
  const text = await askForLogin();
  const usage = { input_tokens: 1, output_tokens: 1 };
  say({
    type: "assistant",
    message: {
      id: `msg-${session_id}`,
      type: "message",
      role: "assistant",
      model: "claude-opus-5-6",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage,
    },
    parent_tool_use_id: null,
    session_id,
    uuid: NodeCrypto.randomUUID(),
  });
  say({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: text,
    stop_reason: "end_turn",
    total_cost_usd: 0,
    usage,
    modelUsage: {},
    permission_denials: [],
    session_id,
    uuid: NodeCrypto.randomUUID(),
  });
});
