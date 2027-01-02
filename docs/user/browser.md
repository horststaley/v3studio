# Built-in browser

V3 Studio includes a built-in preview browser beside your conversation so you and your agents can inspect local dev servers, annotate UI issues, record flows, and test web apps without leaving the thread.

## Open and navigate

- Open the right panel in a thread and choose **Browser** (or click a running dev server in the thread's **Servers** list).
- **Local vs. remote**: On the desktop app, tabs for your local environment run natively. On web, mobile, or remote environments, tabs stream from the host's headless Chromium (a ~120 MB download you start from the tab or Settings → Browser; see [Browser host setup](./remote-access.md#browser-host-setup)). On desktop, tabs you open for a remote environment can also load locally over the [preview tunnel](./remote-access.md#browser-on-a-remote-environment).
- **Passkeys**: Streamed tabs can't use passkeys from the device you're viewing on. If nothing answers a passkey sign-in or registration you start, it fails after about 30 seconds. Use another sign-in method or your own browser.
- **Find on page**: Press `mod+f` inside a desktop browser tab (or use its **⋮** menu if the page intercepts `mod+f`).
- **Default browser (macOS)**: You can set the desktop app as your [default web browser](./default-browser.md).
- **From the terminal**: On Linux hosts, pages that commands in a thread's terminal open, like sign-in links, can open as tabs here. On the desktop app this follows **Open links in** ([details](./terminal.md#links-that-open-a-browser)).

## Profiles, viewports, and settings

Configure defaults in **Settings → Browser**:

- **Browser profiles**: Maintain separate cookie/storage profiles and set a **Default browser profile**. Desktop users can copy signed-in cookies from Chrome, Safari, Firefox, Zen, or Helium ([Import browser sessions](./browser-import.md)).
- **Viewport, zoom & appearance**: Set **Default browser viewport** (fill, freeform, or phone/tablet presets with portrait/landscape rotation), **Default browser zoom**, and **Default browser appearance** (system/light/dark).
- **Links & search**: Configure **Open links in** and **Search engine**.

## Pick elements, annotate, and record

- **Element picker & annotations**: Pick elements or annotate regions on the page to attach them directly into the composer as inline context chips.
- **Screen recordings**: Record browser interactions directly from the tab toolbar. Configure **Browser recording frame rate**, **Show key presses in recordings**, and **Show mouse presses in recordings** in **Settings → Browser**.

## Agent browser access

Agents can open tabs, navigate, click, type, inspect accessibility snapshots, and take screenshots using V3 Studio's `preview_*` tools.

- Toggle **Settings → Browser → Agent browser access** (per environment or project override; takes effect when the next agent session starts). When it is off, V3 Studio also stops turning on [Claude in Chrome](./providers-claude.md#claude-in-chrome) automatically. Your own Claude in Chrome settings, such as `--chrome`, still apply.
- **Floating preview**: By default, agent-opened tabs float over chat, and closing the right panel floats its browser tab (**Settings → Browser → Auto-show floating preview**). Turn this off to open agent tabs in the right panel instead and to close the panel without a float.
- **Take control**: Click **Take control** before interacting with an agent's tab, and release control when you want the agent to resume.
- **Sign in from your phone**: In the mobile app's browser, with control of the tab, choose **Sign in** from the tab's menu. Your password manager can fill its username, password and one-time code fields. **Fill** types each value into the field the page marks for it, without submitting, and only while the page is still on the site the form shows. For a value the page marks no field for, choose **Tap its field**, then tap that field on the page. An agent using the tab can read what you fill in and act as you.
- **A project's dispatcher**: It has this browser too, held to the sites you opened for it. See [A dispatcher's browser](#a-dispatchers-browser).
- **Let an agent sign in itself**: With your Yes, V3 Studio types a login you stored on the server into the agent's tab, and the agent doesn't see it. See [Logins](./logins.md#let-an-agent-sign-in).

## A dispatcher's browser

A [project's dispatcher](./workflows.md) can use websites for you: look something up, fill in a form, or sign in with a login you stored. Its tabs show in its chat, on your phone and on the web. Tap **Take control** to do a part yourself, such as a captcha or terms to accept, and release control when it should go on.

- **Which sites**: The ones its box may reach: GitHub, the usual package sites and those you allowed in the project's workflow settings. This goes for links, redirects, frames, pop-ups and downloads too, also while you control the tab. For any other site it asks you on a card. **Open all other sites** opens every public site. This server, private networks and your tailnet never open.
- **What a page loads**: A page on a site you opened may load scripts, pictures and data from other public sites, or few would work, but never from a site you closed. Such a page, and those it loads from, can pass on what the dispatcher reads or types there. Allow only sites you would trust with that.
- **Its own sign-ins**: Each project's dispatcher has a browser profile of its own. It never has your sign-ins or another project's, and a tab you open in its chat uses its profile too. Only a tab that the desktop app opens itself, as it can for a server on another computer, has your own profile, and the dispatcher can't use that one. When you say Yes to a [stored login](./logins.md#let-an-agent-sign-in), the site stays signed in there until you sign out on it.
- **Never GitHub or V3 Studio**: A dispatcher reads GitHub signed out. Signing in to GitHub there doesn't work, by your own hand either: V3 Studio removes GitHub's cookies with each request. V3 Studio's own address doesn't open.
- **When you turn the dispatcher off**: Its tabs close within about a minute. The sign-ins stay in its profile for when you turn it on again.
- **What it can't do**: Run its own scripts in a page, record a tab, or upload a file from this server. To upload one, take control and choose it yourself.
- **Before it sends**: It is told to ask you on a card before it sends a form that creates an account, publishes, buys or deletes something. That is an instruction it follows, not a lock.
- **If nothing opens**: The server may have no browser yet. In the web app press **Download** under **Settings → Browser**. **Agent browser access** must be on for the project.
