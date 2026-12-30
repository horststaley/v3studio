# loop-vault: the logins V3 Studio's agents may use

A small service that keeps logins in one encrypted file, under a Linux user of its own. You fill it
from the **Logins** page in V3 Studio's settings. It can say which logins it has. It has no request that
gives a password, a key or a 2-factor code out, so agents can't use a login yet.

## Setup

It needs systemd 250 or newer and a running warden (`loop/warden/README.md`), which tells it which
changes are yours. As the user V3 Studio runs as:

```bash
cargo build --release --locked --manifest-path loop/vault/Cargo.toml
sudo ./loop/vault/setup.sh $USER
```

Run it over SSH or at the machine, **not in V3 Studio's own terminal**: it shows the **recovery key**, once.
Keep that key somewhere else, in your password manager for one. Then restart V3 Studio, so its server is in
the group that may ask the store.

The setup makes the user `loop-vault`, seals a key for this machine, makes an empty store, and installs and
starts the service. `--dry-run` prints its commands. Run it again to install a newer version: the store
stays as it is.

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

| Who                                                      | What they can get                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Any other user, V3 Studio's own and the agents' included | Not the file, not its key, not the service's memory                             |
| V3 Studio's user, and an agent that runs as it           | The list: names, sites, user names, whether there is a code. The encrypted file |
| V3 Studio's server                                       | A password or key for the moment it passes on from your form to the store       |
| Root                                                     | Everything                                                                      |
| Someone with the file alone                              | Nothing                                                                         |
| Someone with the file and the recovery key               | Everything                                                                      |

**The server's key** is in `/etc/loop-vault/server-key.cred`, sealed with `systemd-creds`. systemd unseals it
for the service, into memory that no other user reads.

- With a TPM, only this machine can unseal it: the disk alone, or a copy of it, isn't enough.
- Without one, it's sealed with a key of systemd's own, `/var/lib/systemd/credential.secret`, which only root
  reads. That keeps a copy of the store or of `/etc` closed. It doesn't help against someone with the
  whole disk, or a backup of the whole machine: both keys are on it.

It isn't tied to the firmware's state, as an update of the firmware would then lock the store.

## Changes

A change counts only if one of your **confirmed sessions** made it, the ones in the warden's config
(`gate.confirmed_sessions`). V3 Studio's server gives each change a random number and remembers which
session asked for it. The store sends the number to the warden, the warden asks V3 Studio whose it is, and
answers by its own list. V3 Studio answers for a number once, so nobody can use it again. If the warden or
V3 Studio doesn't answer, nothing changes.

This trusts V3 Studio's server to name the session truly, as the warden does for a Yes.

Each change is in the service's log with what was done, the login's number and name, and the session:
`journalctl --unit loop-vault`. A user name, a site or a value never is.

## The file

`/var/lib/loop-vault/logins.age` is a plain [age](https://age-encryption.org) file for two keys, the server's
and the recovery key. Its text is JSON. A change writes a new file beside it, puts it on the disk, and
renames it over the old one: a kill or a power cut leaves the old store or the new one, whole.

The service never makes a store. If the file is missing or can't be read, it answers `damaged` to
everything until you put one back.

## Requests

One line of JSON on `/run/loop-vault/sock`, one line back, then it closes. Unknown and repeated fields are
refused.

| Request                                                                                                            | Answer                                                                                      |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `{"op":"list"}`                                                                                                    | `{"ok":true,"logins":[{"id":1,"name":"…","sites":["…"],"user_name":"…","has_code":false}]}` |
| `{"op":"file"}`                                                                                                    | `{"ok":true,"file":"-----BEGIN AGE ENCRYPTED FILE-----…"}`                                  |
| `{"op":"add","change":"<64 hex>","login":{"name","sites","user_name","password","setup_key"}}`                     | `{"ok":true,"id":1}`                                                                        |
| `{"op":"change","change":"<64 hex>","id":1,"login":{…}}`: only the fields to change; `"setup_key":null` removes it | `{"ok":true}`                                                                               |
| `{"op":"delete","change":"<64 hex>","id":1}`                                                                       | `{"ok":true}`                                                                               |

A refusal is `{"ok":false,"code":"…","reason":"…"}`:

| Code                                                                                          | Why                                                                               |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `bad_request`                                                                                 | Not a request it knows                                                            |
| `invalid_name`, `invalid_sites`, `invalid_user_name`, `invalid_password`, `invalid_setup_key` | That field is empty, too long, or not what it should be                           |
| `not_found`                                                                                   | No login has that number                                                          |
| `full`                                                                                        | It holds 500 logins                                                               |
| `unconfirmed`                                                                                 | The warden said no: not from a confirmed session                                  |
| `unchecked`                                                                                   | The warden gave no answer it could use                                            |
| `damaged`                                                                                     | The file is missing, or can't be read whole                                       |
| `not_saved`                                                                                   | The disk refused. The old store is still there                                    |
| `unsure`                                                                                      | The change is in place, but the disk didn't confirm it. A power cut might undo it |

A 2-factor setup key is the base32 text a site shows, or its `otpauth://totp/` link. The store checks that
it can make codes from it.

## What it's built on

`age` 0.13.0 (MIT or Apache-2.0) for all encryption, with its post-quantum keys, and `totp-rs` 6.0.0 (MIT) for
the codes, both pinned. Then `serde` and `serde_json`, as the warden has.

## Checks

```bash
cd loop/vault
cargo fmt -- --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked
```

CI also runs `tests/setup.sh` as root on its own throwaway machine: the setup, the unit, the sealed key, the real
warden, and what other users can read.
