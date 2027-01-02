#!/usr/bin/env node
// Stands in for Claude Code on the demo server. It is installed and signed out, as on a server whose
// workflows sign in another way. It answers what the server asks to list its models, and a message
// that names a page to open: it opens that with the server's own browser tool, then says so.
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

const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

/** The MCP servers that the server gives this thread, once it has. */
const servers = Promise.withResolvers();

/** Calls one of the server's tools as an agent does. */
const connectTools = async () => {
  const { url, headers } = Object.values(await servers.promise)[0];
  let session = {};
  const post = async (body) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        ...session,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
    const id = response.headers.get("mcp-session-id");
    if (id !== null) session = { "mcp-session-id": id };
    const text = await response.text();
    return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? (text || "{}"));
  };
  await post({
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "demo", version: "1" },
    },
  });
  await post({ method: "notifications/initialized" });
  return (name, input) => post({ id: 1, method: "tools/call", params: { name, arguments: input } });
};

const openPage = async (page, session_id) => {
  const call = await connectTools();
  let opened;
  // The server fetches its browser at the first try, and says so until it has it.
  for (let tries = 0; tries < 5; tries++) {
    opened = await call("preview_open", { url: page });
    if (opened.result?.isError !== true && opened.error === undefined) break;
  }
  const failed = opened.result?.isError === true || opened.error !== undefined;
  const text = failed
    ? `I couldn't open the page. ${JSON.stringify(opened.result?.content ?? opened.error)}`
    : "I have the page open in this chat's browser. You can look at it there, or take it over.";
  say({
    type: "assistant",
    message: {
      id: `msg-${session_id}`,
      type: "message",
      role: "assistant",
      model: "claude-opus-5-6",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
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
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
    session_id,
    uuid: NodeCrypto.randomUUID(),
  });
};

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "user") {
    const page = /https:\/\/\S+/.exec(JSON.stringify(message.message.content))?.[0];
    const named = process.argv.find((arg) => arg.startsWith("--session-id="));
    const session = named?.replace("--session-id=", "") ?? NodeCrypto.randomUUID();
    say({ type: "system", subtype: "init", session_id: session, uuid: NodeCrypto.randomUUID() });
    if (page !== undefined) void openPage(page.replace(/[\\"].*$/, ""), session);
    return;
  }
  if (message.type !== "control_request") return;
  if (message.request.subtype === "mcp_set_servers") servers.resolve(message.request.servers);
  const answer = ANSWERS[message.request?.subtype];
  const about = { request_id: message.request_id };
  const response =
    answer === undefined
      ? { subtype: "error", ...about, error: "The demo doesn't answer this." }
      : { subtype: "success", ...about, response: answer };
  say({ type: "control_response", response });
});
