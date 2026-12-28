# Visual replies and MCP apps

Agents can render self-contained HTML visuals (charts, diagrams, tables, image collages, mockups) and interactive MCP Apps inline in a thread on web, desktop, and mobile.

## Visual replies (HTML renders)

Ask an agent for a visual (e.g. "show this as a chart" or "make a collage of these screenshots"). The rendered page appears above the agent's reply, adapts to your light/dark theme, and runs sandboxed away from your V3 Studio session.

- **Find in thread** searches the text saved when a visual is published. It jumps to the matching visual and outlines it. You cannot search visuals published before this version or on a server without the headless browser.
- **Local images**: Embedded when published so they stay intact even if the original files move or are deleted. Only threads with Full access can reference a local image by path; other threads embed it as a `data:` URI.
- **Preview browser**: Before publishing, agents verify their visual with V3 Studio's headless Chromium, shared with [remote browser tabs](./remote-access.md#browser-host-setup). It is a ~120 MB download from Google that V3 Studio makes only when you press **Download** in **Settings → Browser** (or on a server preview), or after you turn on **Download the headless browser when needed**. Until then, an agent's preview fails and says so; a render still shows the page.
- **Remote content**: Pages load only inline content and files from your V3 Studio server. Scripts, styles, fonts and images from other sites are blocked, so agents inline what they need. Press **Load remote content** on a page to load them for that page, and turn on **Settings → Browser → Agent HTML may load remote content** to let the server's preview load them too. Even then, the server's preview blocks private/local-network IPs; if Clash/Mihomo fake-IP DNS causes CDN loads to fail, inline the resource, add the host to `fake-ip-filter`, or switch proxy DNS to `redir-host`.

## MCP apps

MCP servers supporting the [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) standard render interactive UIs directly below their tool calls (supported on Codex and Claude Code 2.1.301+ on up-to-date V3 Studio servers).

- **Safety**: V3 Studio asks before an MCP app runs non-read-only server tools, posts messages to the thread, opens links (mobile), or saves files. Navigating away from its own page stops the app.
- **Session requirement**: Apps remain viewable after a turn ends, but interacting with them requires the thread's agent session to be running.
- **Full screen**: Expand an app full screen and press `Esc` (or the corner button) to return to the thread.
