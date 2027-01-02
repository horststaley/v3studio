# Logins

A server can keep logins for its agents: a name, the sites it's for, a user name, a password or API key, and a 2-factor setup key if the site has one. They stay on that server, in one encrypted file. An agent can sign in with one after you say Yes on your phone, and never sees the password or the code.

## Set up the store

The store is a small service of its own on the server, so neither V3 Studio nor an agent can read its file. **Settings → Logins** says so when a server has none, and shows the command that installs it. Run that on the server, in a V3 Studio checkout, over SSH or at the machine. The [setup guide](../../loop/vault/README.md) has the details.

The setup shows a **recovery key**, once. Keep it somewhere other than the server, such as your password manager. Then restart V3 Studio on the server.

## Add, change or delete a login

1. Open **Settings → Logins** on the web or your phone.
2. Choose **Add login**, or open one that is there.
3. Fill in the form and save. For an API key, leave the user name empty and put the key in the password field.

- A saved password is never shown. To replace it, type a new one; leave the field empty to keep it.
- Your password manager can fill in the user name and the password, on the web and above the phone's keyboard. Filling never saves the form.
- For 2-factor codes, paste the setup key the site shows as text, or its `otpauth://` link.
- Only a device you confirmed as your own can change logins: one in `gate.confirmed_sessions` of the loop's [warden](../../loop/warden/README.md). Other devices of yours see the list and are refused a change.

## Let an agent sign in

You need the [loop's workflows](../../loop/workflows/README.md) on the server, and your phone [added on the server](../../loop/warden/README.md#signed-answers), because your phone signs a Yes to a login. The web shows the card too, but there you can only say No.

An agent sees the names, sites and user names of your logins. When it needs one, it opens the site in V3 Studio's own browser and asks you. The card comes to its thread and to **Needs you**, with a notification. It says who asks, in which project, for which login, on which site, and why.

| Answer                   | What it allows                                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| **Yes, once**            | One sign-in in that tab. It lasts 5 minutes, enough for a site that asks for the password or the code on its next page           |
| **Yes, for this thread** | Every sign-in with this login on this site from this thread, until the thread ends or you archive or settle it, 24 hours at most |
| **No**                   | Nothing                                                                                                                          |

V3 Studio then types the login into the page. It checks right before it types that the page is on a site saved with that login, and it never presses the page's button. What it typed is hidden in the agent's snapshots, with what the page logs and asks for. Until the page goes on to the next one, the agent can't run scripts, press keys together (as for copying), drag, record or wait for a text there, and is told so. A tab that this page opened, or that opened it, waits until then too. You can **take control** of the tab at any time, for example for a captcha.

A project's dispatcher can ask too, for the sites open to it, but never for GitHub or V3 Studio: it is refused, and you aren't asked. See [A dispatcher's browser](./browser.md#a-dispatchers-browser).

It types nothing if the form is an embedded page of another site, or if the page marks no field for a user name, password or code. Passkeys and codes by text or email don't work either. The agent hears what is missing, and you can take over the tab.

**Once signed in, the agent can do on that site what the account can.** Give it an account with few rights where you can.

### A key for an MCP server

An agent can also ask to put a stored key into an MCP server's settings. The server's address must be `https` on a site saved with that login.

**From then on, a chat agent on this server can read the key**, and the card says so. Your Yes is for saving it once. Ending your Yeses doesn't take the key back: delete it on the site.

### See and end what you allowed

**Settings → Logins** shows when each login was last used, and in which thread and project. While a Yes still holds, it is listed there too, and **End them all** ends every one. A tab that is already signed in stays signed in: sign out on the site.

### What an agent could still get

- An agent in a chat runs as V3 Studio's own Linux user, not in a [box](../../loop/boxes/README.md). One that sets out to could change V3 Studio itself, and get the password and the current code of a login while your Yes to it holds. It gets no other login, and without your phone's signature none.
- A script the agent ran on the same site earlier may have left something there that a later sign-in page uses.
- A site that writes your password into its own address or storage, has a button that copies it, or shows it on a page after the sign-in, can give it to the agent.

## Keep a copy

**Download** on the Logins page saves the encrypted file. Without the recovery key nobody can open it, you included. To put it back, on the same server or a new one, see [Putting a file back](../../loop/vault/README.md#putting-a-file-back).
