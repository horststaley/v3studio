# What `root.rs` must always keep

The properties of the check that decides whether root runs a command (GEN-278), in plain English. 1 to 5 follow
from the ticket's decisions, and 6 is the author's own. `aristotle-spec.md` has the properties of the rest of this
folder.

`agreed` reads a question and its answer from V3 Studio, which isn't trusted to be right. It gives the command that
root then runs exactly as given, or says why there is none.

1. **No two commands share a card.** For any two commands in which `problem` finds nothing, equal texts from `body`
   mean equal commands: the same `does`, `reason` and `machine`, the same words and scripts in the same order, and the
   same minutes.
2. **No two lists of words read the same.** `shown` gives different texts for any two different lists of words that
   `problem` accepts, also with an empty word, a word that is only a quote, or one that looks like a quoted one.
3. **What comes back is what was shown.** When `agreed` gives a command, `owner_yes` gave a Yes to this run's question,
   and the question's data is `command` and `body` and nothing else. `command` is the command given back, `problem`
   finds nothing in it, and `body` is its text, byte for byte.
4. **15 minutes.** When `agreed` gives a command, the answer's `answeredAt`, in whole seconds, isn't later than the
   clock, which is read after V3 Studio answered, and is at most 900 seconds before it. A time that is missing or has
   another form is an error. No clock makes the sum overflow.
5. **The limits.** A command that `agreed` gives has 1 to 100 words, none with a tab or a line feed, and the first
   doesn't start with `-`. As `shown` writes it, it is at most 1000 bytes. It has at most 5 scripts, each with a name
   of its own of at most 64 bytes, and at most 8000 bytes in all of them together. Its limit is 1 to 240 minutes.
6. **`whole_seconds` never panics,** whatever the text. It takes only a time that ends in `Z`, drops a fraction of one
   or more digits, and gives what `parse_utc` gives for the rest.

## What is known

Two Aristotle runs checked `root.rs`: as it is at `dd8a61bda1`, and again at `0b81a75adc` (GEN-280), with the same
outcome. No run has seen one change since then: `signed.rs`, whose check `owner_yes` calls, refuses a question with more
than 10 choices. A change to `root.rs`, or to what it calls, needs a new run.

- **Proved:** 1 to 5, and in 6 what `whole_seconds` takes and gives, each for every call that returns.
- **Open:** that `whole_seconds` never panics. The run couldn't decide it, and found no counterexample.
- **Assumed:** Rust's standard library, `serde`, `serde_json` and `sha2` do what their documentation says, `format!`
  among it, and the same without the `miri` flag that the checked build set. `serde_json` 1.0.157 compares two values
  as its code does. `parse_utc` takes only a real UTC time from 1970 on, in the form `YYYY-MM-DDTHH:MM:SSZ`, and gives
  its Unix seconds: the run didn't read it. `sha256_hex` gives a text for any bytes. The check of a phone's signature
  is right.

## What 4 doesn't say

`answeredAt` is V3 Studio's own word, and the phone's signature doesn't cover it. Against a V3 Studio that lies, the
limit isn't 15 minutes but the time that a signature counts: see `loop/warden/README.md`, "Signed answers".
