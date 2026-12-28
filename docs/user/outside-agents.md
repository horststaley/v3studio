# Outside agents

Connect external agents (Claude Code or Codex in your terminal, ChatGPT, or any OAuth-capable MCP client) to your V3 Studio environment over MCP to read projects/threads, launch and message threads, and monitor events.

## Quick setup

Copy the environment's MCP address (see below) and add it to your app as shown under [CLI clients and ChatGPT](#cli-clients-and-chatgpt). Upstream T3 Code's **Use in another app (MCP)** wizard and its hosted sign-in go through T3 Connect, which V3 Studio doesn't have, so V3 Studio doesn't offer them.

- Cloud assistants (like ChatGPT or Claude) need an `https://` address for the environment that they can reach from the internet, such as one your own proxy serves.
- To also reach other machines through the same connection, [link them](./remote-access.md#link-another-environment).
- On a headless host, run `v3studio mcp url` to print the running server's MCP endpoint.
- To copy the raw MCP endpoint (`https://<environment-address>/mcp`) of the machine you are on, use **MCP URL** in **Settings → Sharing & access**: it is a `localhost` or `https://` address. For a saved remote environment, open its menu in **Settings → Environments → Copy MCP URL**. OAuth requires `https://` or `localhost` (plain `http://` LAN/Tailscale addresses cannot complete OAuth).

### CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http v3studio https://<environment-address>/mcp
  claude mcp login v3studio   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add v3studio --url https://<environment-address>/mcp
  codex mcp login v3studio    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (in an already-authorized browser, or with a one-time pairing code from **Settings → Sharing & access** / `v3studio auth pairing create`).

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

## Available tools and limits

Tools that act as a running V3 Studio thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `t3_worktree_handoff`) only work for agents running **inside** V3 Studio.

- Use `t3_thread_launch` + `t3_thread_wait` / `t3_thread_read` to run and follow work.
- If a launch reply is lost, call `t3_thread_list` from the same session with the original `clientRequestId`, project and environment. Use `allProjects: true` for Scratch. An empty list can mean the launch is still in flight. Retrying `t3_thread_launch` can start work if the first request never arrived.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `t3_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory) for turn, approval, guest, PR watch, and workflow events. For local webhook testing, set `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`v3studio thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(v3studio thread start . "Find why the tests are slow")
v3studio thread send "$id" "Now fix it" --wait
v3studio thread send "$id" "Start over: review the diff" --fresh
v3studio thread show "$id"
v3studio thread configure "$id" --provider codex --model gpt-5.5
v3studio thread settle "$id"
v3studio thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- Without `--worktree`, a thread starts where the project's new threads do by default. Pass `--local` to start it in the project folder even when that default is a new worktree.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `v3studio thread configure` prints a thread's provider and model. With `--provider` and `--model` (and `--option`), it saves them right away, as the `t3_thread_configure` tool does. A running turn keeps its model, and the next turn uses the new one. A running turn blocks a provider change.
- To start a fresh provider session in the same thread, pass `--fresh` to `v3studio thread send`. The composer's `/clear` does not work here: `v3studio thread send` passes it to the provider as ordinary message text.
- `v3studio thread list` shows a thread that asked a question as `needs input`. `v3studio thread send` answers that question instead of queuing a new turn. With `--fresh` it exits with an error until the question is answered.
- `v3studio thread settle` moves a finished thread out of the active list, as Settle does in the app. A new message brings it back, or run `v3studio thread unsettle`.
- `v3studio thread show --json` gives each message `createdBy` (`user`, `agent`, or `system`), `creationSource`, and `senderThreadId`. `creationSource` records how the message reached the thread (`web`, `mobile`, `mcp`, `provider`, or `server`). For messages sent from the composer, the web and desktop apps use `web` and the mobile app uses `mobile`. `mcp` covers sends from another thread, an outside agent, or a `v3studio thread` command. A person's answer to an agent's question can have `creationSource` set to `server`. A `null` `createdBy` or `creationSource` means that detail is unknown. A `null` `senderThreadId` means no thread on this machine is recorded as the sender. A sender on a linked machine is not shown.
