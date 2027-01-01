# loop-vault: the logins V3 Studio's agents may use

A small service that keeps logins in one encrypted file, under a Linux user of its own. You fill it
from the **Logins** page in V3 Studio's settings. It says which logins it has to whoever may ask. It gives a
password, a key or a 2-factor code out only for a use your phone signed a Yes to.

## Setup

It needs systemd 250 or newer and a running warden (`loop/warden/README.md`), which tells it which
changes are yours. As the user V3 Studio runs as:

```bash
cargo build --release --locked --manifest-path loop/vault/Cargo.toml
sudo ./loop/vault/setup.sh $USER
```

Run it over SSH or at the machine, **not in V3 Studio's own terminal**: it shows the **recovery key**, once.
Keep that key somewhere else, in your password manager for one. **The install is done only once you have seen
the recovery key and written it down.** Then restart V3 Studio, so its server is in the group that may ask the
store.

If the setup stops before it's done, run it again. If a store was made whose key may never have been shown, it
says so, starts nothing, and gives the two steps to a new one. If it showed the key and you didn't write it down,
make a new store too, as under "If you lose the recovery key" below, before you type any login.

The setup makes the user `loop-vault`, seals a key for this machine, makes an empty store, and installs and
starts the service. `--dry-run` prints its commands. Run it again to install a newer version: the store
stays as it is. Only one setup runs at a time: a second one stops and changes nothing.

## Putting a file back

"Download" on the Logins page saves the store's file as it is on disk, encrypted. To put one back, on this
machine or a new one:

```bash
sudo ./loop/vault/setup.sh --restore v3studio-logins.age $USER
```

It asks for the recovery key, and the file then takes the place of every login the store holds. With a wrong
key, or a file that isn't whole, nothing changes. The recovery key stays the same.
If the command is cut short, run it again.

If you lose the recovery key, the store goes on working on this machine, but nothing can put its file back
on another. Then make a new store: stop the service, move `/var/lib/loop-vault/logins.age` away, run the
setup, and type the logins again.

## Who can read what

| Who                                                      | What they can get                                                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Any other user, V3 Studio's own and the agents' included | Not the file, not its key, not the service's memory                                                                                  |
| V3 Studio's user, and an agent that runs as it           | The list: names, sites, user names, whether there is a code, last uses, the Yeses that hold. The encrypted file                      |
| V3 Studio's server                                       | A password or key for the moment it passes on from your form to the store, or from the store into a page or an MCP server's settings |
| An agent that signs in with your Yes                     | Not the password or the code. What the account can do on that site                                                                   |
| A chat agent, after your Yes to a key for an MCP server  | That key, from then on: it is in settings that V3 Studio's user reads                                                                |
| Root                                                     | Everything                                                                                                                           |
| Someone with the file alone                              | Nothing                                                                                                                              |
| Someone with the file and the recovery key               | Everything                                                                                                                           |

**The server's key** is in `/etc/loop-vault/server-key.cred`, sealed with `systemd-creds`. systemd unseals it
for the service, into memory that no other user reads.

- With a TPM, only this machine can unseal it: the disk alone, or a copy of it, isn't enough.
- Without one, it's sealed with a key of systemd's own, `/var/lib/systemd/credential.secret`, which only root
  reads. That keeps a copy of the store or of `/etc` closed. It doesn't help against someone with the
  whole disk, or a backup of the whole machine: both keys are on it.

It isn't tied to the firmware's state, as an update of the firmware would then lock the store.

**An agent outside a box runs as V3 Studio's own Linux user**, so Linux keeps nothing of V3 Studio's from it.
One that sets out to could put a program of its own in the server's place. While a Yes holds, that program gets
what the Yes gives out: one login's password and current code, 5 minutes for "once" and 24 hours at most for a
thread. It gets no other login, and none without a Yes your phone signed. These keep it to that:

- The store asks the warden, not V3 Studio, whether you said Yes, and the warden takes your phone's signature.
- An agent that only reaches the store's socket gets nothing. V3 Studio has to be asking for that use itself.
- V3 Studio's server doesn't open Node's debugger on a signal, which any program of its user could send.
- An agent in a box doesn't reach the store or the server's memory at all.

## Changes

A change counts only if one of your **confirmed sessions** made it, the ones in the warden's config
(`gate.confirmed_sessions`). V3 Studio's server gives each change a random number and remembers which
session asked for it. The store sends the number to the warden, the warden asks V3 Studio whose it is, and
answers by its own list. V3 Studio answers for a number once, so nobody can use it again. If the warden or
V3 Studio doesn't answer, nothing changes.

This trusts V3 Studio's server to name the session truly, as the warden does for a Yes.

Each change is in the service's log with what was done, the login's number and name, and the session:
`journalctl --unit loop-vault`. A user name, a site or a value never is.

## The use of a login

An agent asks with `t3_logins`, `loop-login` puts up the card, and your phone signs the Yes
(`loop/workflows/README.md`, "The use of a login"). V3 Studio's server then asks the store for the values,
naming the run. The store:

1. asks the warden whether V3 Studio asks for this use right now (`loop/warden/README.md`, "The use of a login");
2. asks the warden for the signed Yes, the first time a run is used, and keeps a record of it with its end;
3. gives the values out only if the record covers this use, now.

| Your Yes             | Covers                                                                           | Ends                                                  |
| -------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Yes, once, a tab     | This login, on this site, for this thread, in this tab                           | 5 minutes after its first use                         |
| Yes, once, a key     | This login, for this header of this MCP server, for this thread                  | With its first use                                    |
| Yes, for this thread | This login, on this site, for this thread, in any tab of it. Never an MCP server | 24 hours after you signed it, or when the thread ends |

- The end is set as the Yes is taken and only ever moves nearer. A restart keeps it.
- A run gives one Yes. It is kept for 2 hours after its first use even once it's over, so it can't be taken again.
  The one exception: a request finds its Yes not used yet, and then stands still. Meanwhile another request uses
  that Yes. Once the Yes is over and more than 2 hours have passed since that use, the first use of a different Yes
  clears it from the record. The request that stood still can then take it anew, for the same login and the same
  place: a Yes for once for 5 minutes or one key more, and a Yes for a thread that has ended since until 24 hours
  after you signed it. It can't unless it was signed after the last "End them all".
- "End them all" on the Logins page ends every Yes, with any signed until then that no use has taken yet.
  It goes by the signed time, which only the phone could make later. So a phone whose clock is some minutes behind
  has its Yeses refused for those minutes after "End them all", and the agent has to ask again.
- The login must still be the one the card showed: its name, its user name, and the site among its sites. If you
  changed one of these, the agent has to ask again.
- For a tab it gives the user name, the password and the current code. For an MCP server, the password alone.
- The use is on the disk before a value goes out. If the disk refuses, nothing goes out.

The records are in `/var/lib/loop-vault/uses.json`, for the service alone, with the last use of each login. It holds
no password, key or code. If it's damaged, no login can be used until every Yes is ended, which writes it anew.
The Logins page then has no Yes to list, and so no button to end them. Run this instead:

```bash
sudo python3 -c 'import socket; s = socket.socket(socket.AF_UNIX); s.connect("/run/loop-vault/sock"); s.sendall(b"{\"op\":\"end\"}\n"); print(s.recv(200))'
```

Each use is in the service's log: the login's number and name, the site, the thread, the project and the run.

## The file

`/var/lib/loop-vault/logins.age` is a plain [age](https://age-encryption.org) file for two keys, the server's
and the recovery key. Its text is JSON. A change writes a new file beside it, puts it on the disk, and
renames it over the old one: a kill or a power cut leaves the old store or the new one, whole.

The setup makes the first file, and only where there is none: of two made at once, one is put in place and the
other is refused. The service never makes a store. If the file is missing or can't be read, it answers `damaged` to
everything until you put one back.

## Requests

One line of JSON on `/run/loop-vault/sock`, one line back, then it closes. Unknown and repeated fields are
refused. It serves 16 connections at once, and the next ones wait their turn.

| Request                                                                                                                                       | Answer                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `{"op":"list"}`                                                                                                                               | `{"ok":true,"logins":[{"id":1,"name":"…","sites":["…"],"user_name":"…","has_code":false}]}` |
| `{"op":"use","use":"<64 hex>","run":"…","login":1,"site":"…","thread":"…","target":{"tab":"…"}}`, or the target `{"server","header","scope"}` | `{"ok":true,"user_name":"…","password":"…","code":"…","until":1798559161}`                  |
| `{"op":"end"}`: every Yes, or with `"thread":"…"` that thread's                                                                               | `{"ok":true}`                                                                               |
| `{"op":"file"}`                                                                                                                               | `{"ok":true,"file":"-----BEGIN AGE ENCRYPTED FILE-----…"}`                                  |
| `{"op":"add","change":"<64 hex>","login":{"name","sites","user_name","password","setup_key"}}`                                                | `{"ok":true,"id":1}`                                                                        |
| `{"op":"change","change":"<64 hex>","id":1,"login":{…}}`: only the fields to change; `"setup_key":null` removes it                            | `{"ok":true}`                                                                               |
| `{"op":"delete","change":"<64 hex>","id":1}`                                                                                                  | `{"ok":true}`                                                                               |

`list` also has a login's `last_use` (`at`, `thread_title`, `project`) once there is one, and `yeses`: each Yes
that holds, with its `run`, `login`, `site`, `thread`, `thread_title`, `project`, `until`, and its `tab` if it is
for one tab. Times are in seconds since 1970.

A refusal is `{"ok":false,"code":"…","reason":"…"}`:

| Code                                                                                          | Why                                                                                       |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `bad_request`                                                                                 | Not a request it knows                                                                    |
| `invalid_name`, `invalid_sites`, `invalid_user_name`, `invalid_password`, `invalid_setup_key` | That field is empty, too long, or not what it should be                                   |
| `not_found`                                                                                   | No login has that number                                                                  |
| `full`                                                                                        | It holds 500 logins, or 1,000 Yeses                                                       |
| `unconfirmed`                                                                                 | The warden said no: not from a confirmed session                                          |
| `unchecked`                                                                                   | The warden gave no answer it could use                                                    |
| `damaged`                                                                                     | The file is missing, or can't be read whole                                               |
| `not_saved`                                                                                   | The disk refused. The old store is still there                                            |
| `no_yes`                                                                                      | The warden found no Yes that counts, or V3 Studio isn't asking for this use               |
| `ended`                                                                                       | The Yes is over, or was ended                                                             |
| `other_use`                                                                                   | The Yes is for another login, site, thread, tab or server, or the login was changed since |
| `unsure`                                                                                      | The change is in place, but the disk didn't confirm it. A power cut might undo it         |

A 2-factor setup key is the base32 text a site shows, or its `otpauth://totp/` link. The store checks that
it can make codes from it.

## What it's built on

`age` 0.13.0 (MIT or Apache-2.0) for all encryption, with its post-quantum keys, and `totp-rs` 6.0.0 (MIT) for
the codes, both pinned. Then `serde` and `serde_json`, as the warden has.

## What is proved

[src/aristotle-proof.md](src/aristotle-proof.md) says what a formal proof showed about this code, at which commit,
and what it left open.

## Checks

```bash
cd loop/vault
cargo fmt -- --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked
```

CI also runs `tests/setup.sh` as root on its own throwaway machine: the setup, the unit, the sealed key, the real
warden, a use on a Yes that a made-up phone signed, and what other users can read.
