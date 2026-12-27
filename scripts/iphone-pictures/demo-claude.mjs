#!/usr/bin/env node
// Stands in for Claude Code on the demo server. It is installed and signed out, as on a server whose
// workflows sign in another way, and it answers only what the server asks to list its models.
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
  get_usage: { session: {}, rate_limits_available: false, rate_limits: null },
};

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type !== "control_request") return;
  const answer = ANSWERS[message.request?.subtype];
  const about = { request_id: message.request_id };
  const response =
    answer === undefined
      ? { subtype: "error", ...about, error: "The demo doesn't answer this." }
      : { subtype: "success", ...about, response: answer };
  process.stdout.write(`${JSON.stringify({ type: "control_response", response })}\n`);
});
