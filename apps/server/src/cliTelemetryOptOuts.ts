/**
 * Each CLI's own switch for the usage data it sends by itself. The server sets them in its
 * environment at start, so every command it runs inherits them, Git included (gh and src can be
 * Git's credential helper), and so do its integrated terminals and agent shells. A value already
 * in the server's environment is kept.
 */
const CLI_TELEMETRY_OPT_OUTS = {
  // Azure CLI: usage data to Microsoft.
  AZURE_CORE_COLLECT_TELEMETRY: "no",
  // GitLab CLI: command usage events to the GitLab host.
  GLAB_SEND_TELEMETRY: "0",
  // GitHub CLI: usage and auth refresh events. Takes precedence over DO_NOT_TRACK.
  GH_TELEMETRY: "0",
  // Homebrew: analytics for `brew info` and `brew upgrade`.
  HOMEBREW_NO_ANALYTICS: "1",
  // TanStack Source CLI: its own telemetry.
  SRC_NO_TELEMETRY: "1",
  // Claude Code: usage telemetry and error reports to Anthropic. Not
  // CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, which also stops its update checks.
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  // Cursor Origin CLI: usage events to Cursor.
  ORIGIN_NO_TELEMETRY: "1",
  // Graphite's CLI, the `gt` that forge discovery may find: command traces to Graphite. 1.7.20's
  // code reads this variable and 1.8.7 still contains it; its docs don't name it.
  GRAPHITE_DISABLE_TELEMETRY: "1",
  // Kiro CLI: usage data and error reports to AWS. 3.8.2's binary names it beside Q_DISABLE_TELEMETRY,
  // which the Amazon Q Developer CLI it grew from reads as off; its docs name neither.
  KIRO_DISABLE_TELEMETRY: "1",
  // GitHub Copilot CLI: usage events to GitHub and sign-in events to Microsoft. Only "true" counts.
  COPILOT_TELEMETRY_DISABLED: "true",
} as const;

export function applyCliTelemetryOptOuts(env: NodeJS.ProcessEnv): void {
  for (const [name, value] of Object.entries(CLI_TELEMETRY_OPT_OUTS)) {
    if (env[name] === undefined) env[name] = value;
  }
}
