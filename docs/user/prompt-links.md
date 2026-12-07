# Prompt links

A prompt link opens V3 Studio with a prefilled draft—useful for sharing prompts or adding one-click fixes in pull request comments.

Links **never** auto-send or change your permission mode, branch, or worktree. They only open a draft for you to review and send.

## Create a link

- **From the composer**: Open the command palette and choose **Copy prompt link** (or **Copy prompt link with repo and model** in a project with a recognized source control host).
- **From a sent message**: Click **Copy prompt link**.
- **By hand** (URL-encode the prompt, e.g. with `encodeURIComponent`):

```text
https://<your-server>/new?prompt=Rate%20my%20swearing
https://<your-server>/new?prompt=Fix%20the%20build&repo=owner/name&provider=codex&model=gpt-5.5
https://<your-server>/new?pr=owner/name/123&prompt=Fix%20the%20failing%20check
```

Copied links point at the web app you are using, on the address of the server that serves it. The desktop and mobile apps have no such address, so they don't offer **Copy prompt link**.

| Parameter  | Description                                                       |
| ---------- | ----------------------------------------------------------------- |
| `prompt`   | Draft text (up to 8,000 characters). Required unless `pr` is set. |
| `repo`     | Repository: `owner/name` on GitHub, or a repository URL.          |
| `provider` | Provider ID (e.g. `codex`, `claude`).                             |
| `model`    | Model ID or name for that provider.                               |
| `pr`       | Pull request: `owner/name/123` on GitHub, or a pull request URL.  |

## How links open

A link opens the web app on the server it names. The desktop and mobile apps also open `v3studio://` links, and read links from upstream's hosted app (`app.t3.codes`) pasted into them; tapping one elsewhere doesn't open the mobile app. With V3 Studio as your [default browser](./default-browser.md), the desktop app opens links to the servers you've added in the app.

- **No `repo`**: Opens a no-project draft on your last-used machine.
- **`repo`**: Opens in your most recent project for that repo (or offers **Clone** / **Use without project**).
- **`provider` / `model`**: Applied if configured; otherwise falls back to your default with a notice.
- **`pr`**: Opens the thread linked to that PR, or prepares a new worktree draft on the PR branch after you confirm checkout.
- **Thread prompt link** (`https://<your-server>/<environment>/<thread>?prompt=…`): Prefills that thread's composer (asks before overwriting an existing draft).

`repo` and `pr` URLs work on any source control host V3 Studio supports, such as GitLab or Bitbucket Cloud. Links to other hosts are refused, and a repository off GitHub is always shown with its host.

V3 Studio strips invisible characters (such as zero-width and hidden tag characters) and warns you if a prompt contained them.

## Share a thread

**Copy thread** copies the thread as a chip for any composer, with a link: in the web app, `https://<your-server>/threads/<environment>/<thread>` on the address you are using; in the desktop and mobile apps, an in-app `t3-thread://` link that only V3 Studio opens. Only someone connected to the machine running that thread can view it.
