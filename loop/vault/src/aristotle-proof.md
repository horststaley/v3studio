# What is proved about `loop/vault/src`

Aristotle's proof run for GEN-279 (PR #172), on the code at `d116c8c95c4b`, against the properties in
[aristotle-spec.md](aristotle-spec.md) and some added on the way. It ended with 88 rows proved, 17 refuted and 70
unresolved. Nine of the proved rows are there twice, and 62 of the unresolved are the spec's own rows from before
the code existed, each checked again under the code's names. So it comes to 79 proved, 17 refuted and 8 open.

**A proof is about the code at that commit.** `code.rs` and `json.rs` are the same since. GEN-280 (#178) changed
`book.rs`, `lib.rs`, `request.rs`, `vault.rs`, `server.rs` and `main.rs`, and added `uses.rs`, which this run never saw.
GEN-290 changed `store.rs`, `server.rs` and `main.rs`. For what changed, the tests stand, not the proofs.

## Proved

- **The book:** ids are unique and never used again; an add, a change and a delete do exactly what they say and leave
  every other login alone; at most 500 logins; a list shows only the public fields.
- **Requests and setup keys:** each is read by exactly the stated rules, and a stored setup key can't make the
  service fail. A warden's answer is taken for an allow only where the rules say so.
- **Replacing the file:** at every moment, a kill leaves the whole old file or the whole new one. So does a power cut,
  if the old file was safely on the disk. If the change before ended "unsure", the file from before that change may
  come back instead, or none after an "unsure" make. With the same condition, "saved", "not saved" and "unsure" mean
  what they say. Of the other files in the folder only the second one, the store's name with `.new`, is touched.
- **Making and restoring:** one make at a time refuses where a file is, and gives the recovery key back exactly when its store is in
  place, and writes it nowhere. A restore with a wrong key or a broken file changes nothing.
- **Answers:** nothing is saved without the warden's allow. No reply and no log line held a password or a setup key,
  but for the encrypted file; the reply that gives a login out for a signed Yes came later, with GEN-280.
  Every file saved is sealed for both keys. Changes are made one at a time. A served connection is written one reply
  at most, and the whole of it if it sent a line, or more bytes than one may have, and takes the reply in time.

## Refuted: the code was wrong

Five rows, four faults. GEN-290 fixed them, each with a test; no proof has been run on the fixes.

| Row                                                                         | What was wrong                                                           | Now                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `main.make_key_shown_or_failure_reported`                                   | With its output closed, `make` said success and showed the key nowhere   | It refuses before it makes the store                              |
| `main.make_key_written_when_stdout_open`                                    | A warning that couldn't be written ended `make` before the key was shown | The key comes first, and a warning never ends it                  |
| `store::make.concurrent_runs_key_opens_store`                               | Two at once could give a key that doesn't open the store                 | One makes the store, the other is refused                         |
| `server::serve.one_reply_then_close`, `server::serve.changes_one_at_a_time` | The connection after 16 open ones was dropped without a reply            | It waits for a free place. Both are proved for served connections |

## Refuted: the statement was wrong

Twelve rows, where the code does what it should. Each was put right and then proved.

| Rows                                                                                                                                                                                                                        | What was wrong with them                                                                                                 | What replaced them                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `store::decode.encode_round_trip`                                                                                                                                                                                           | It wanted any book read back, also one that breaks the store's own rules                                                 | `round_trip_for_checked_books`                                                                    |
| `request::read_warden_answer.reference_reading`, and of `vault::Vault::answer` `replies_hold_no_secret` and `log_holds_no_secret`                                                                                           | They took a warden's answer that can't be read whole for an allow. The code refuses it                                   | The same under `serde_reading`, `never_allows_beyond_reference`, `unreadable_answer_only_refuses` |
| Of `vault::Vault::answer`: `list_reply_exact`, `add_reply_exact`, `change_delete_reply_exact`, `file_reply_exact`, `warden_asked_last_and_once`, `saved_file_is_exact_new_book`, `refusal_codes`, `each_change_logged_once` | They also wanted a book with an unreadable recovery key to open, which another row forbids. Some had the fault above too | The same for `checked_books`, or under `serde_reading`                                            |

## Open

- `store::make.writes_empty_book`, `store::restore.writes_same_book`, `store::make.book_recovery_text_parses` and
  `store::make.single_run_succeeds_only_with_store_and_its_key`: `age` doesn't document that a public key it writes as
  text reads back as the same key. The first two are proved if it does. The tests read such keys back.
- `store::decode.recovery_key_parses`: nor does `age` document that every text it reads as a public key is the public
  half of a key. That the store takes only a book whose recovery key `age` reads is proved.
- `code::Key::code.rfc6238`: `totp-rs` doesn't document that a code keeps its leading zeros. Proved if it does. The
  tests have RFC 6238's 18 examples, one with a leading zero.
- `store::replace.ends`: that a replacement ends. No proof here says that a call returns, only what holds once it has.
- `server::serve.dropped_connection_no_effect`: that a connection the service drops changes nothing, proved in part.
  One is still dropped when the system can't start a thread for it.

## Assumed

- Linux's files behave as documented: a rename is whole, and what the disk confirmed outlasts a power cut.
- Rust's standard library, `age`, `serde_json` and `totp-rs` do what their documentation says.
- For many of the rows on answers, connections, making and restoring, also what `age` doesn't promise: that encrypting in memory for
  two valid keys succeeds, and that decrypting a whole file with one of its keys succeeds and gives the same text.
- Root on the server is trusted, and nothing else writes in the store's folder.
- V3 Studio's server names the session of a change truly, and the warden judges by it.
