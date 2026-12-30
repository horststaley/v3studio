# Logins

A server can keep logins for its agents: a name, the sites it's for, a user name, a password or API key, and a 2-factor setup key if the site has one. They stay on that server, in one encrypted file.

**Agents can't use these logins yet.** For now you can fill the store and keep it up to date. To let an agent have a password today, see [Secrets](./secrets.md).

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

## Keep a copy

**Download** on the Logins page saves the encrypted file. Without the recovery key nobody can open it, you included. To put it back, on the same server or a new one, see [Putting a file back](../../loop/vault/README.md#putting-a-file-back).
