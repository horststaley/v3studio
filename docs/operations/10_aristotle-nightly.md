# Aristotle's nightly review

Aristotle, a proof service, can review a repository's C, C++, Rust and Verilog code once a night, in GitHub Actions.
One workflow file does it, the same in every repository but for two lines. V3 Studio reads each night and has the
project's dispatcher look at what it found ("Each night", in the [loop's guide](../../loop/workflows/README.md#each-night)).

## What a night does

- It reviews the code that changed since the last night that passed, on `main` alone. With no new commit, or none in the
  code it is to review, nothing runs on Aristotle and nothing is billed.
- It starts by GitHub's clock or by hand, never from a pull request. One started by hand waits for the one that is going.
  A start by hand can name a commit to review from; its pass doesn't count as a night that passed.
- **It is red for more than one reason.** Exit code 1: Aristotle refuted a property, or stopped with a question. Any
  other code: the review didn't finish. "No new commits since … failed": nothing ran, and what that night found stands.
- **After a fault, every later night with new commits reviews the same code again,** until one passes.
- **A green night isn't a proof.** Its "No result" counts what Aristotle neither proved nor refuted.
- Anyone can read a public repository's logs, so a job prints counts alone. Aristotle's own output, which links the run
  and says how to set a fault off, stays on the runner. The rest is in the Aristotle project that the job names.

## Setting it up

1. On GitHub, under **Settings**, **Environments**, make one named `aristotle`. Under "Deployment branches and tags",
   allow `main` alone. Do this first: a workflow that names an environment that isn't there makes one any branch may use.
2. Add the Aristotle key to that environment, as the secret `ARISTOTLE_API_KEY`. It must be of the same Aristotle account
   as the login V3 Studio reads with, or V3 Studio finds no night by its name. Each night is billed to it.
3. Put the file below at `.github/workflows/aristotle-nightly.yml`, by that name, with this repository's own `FOLDER` and
   `CODE`. Look first at what they pick, which needs no key and starts nothing:

   ```sh
   ARISTOTLE_PATHS="$(printf 'src\nlib')" aristotle review --directory . --scope changed --base-ref COMMIT --dry-run
   ```

4. Its clock starts once it is on `main`. Start the first night by hand, to see what one costs.

When the CLI has a new release, change the image's digest here and in each repository. Keep the names of the workflow
and its run, of its job (`review`), and of the steps that find what changed and review it, and the `Properties:` line: V3
Studio reads a night by them (`loop/workflows/lib/nightFile.ts`). With another name, a night reads as one that it isn't.

## The file

```yaml
# Every night, Aristotle reviews the code that changed on main since the last night that passed.
# A night with no new commits, or none that change the code named below, starts no Aristotle run.
# It uses the API key in the secret ARISTOTLE_API_KEY of this repository's environment "aristotle", which only main may
# use, and each run is billed to it.
name: Aristotle nightly
# A run from a chosen commit has another name, as its pass says nothing of the code before that commit.
run-name: Aristotle nightly${{ inputs.since && ' from a chosen commit' || '' }}

on:
  schedule:
    - cron: "43 7 * * *" # 07:43 UTC. GitHub may start it late or drop it; the next night covers what was missed.
  workflow_dispatch:
    inputs:
      since:
        description: "Review everything since this commit. Empty: since the last night that passed."
        required: false

permissions:
  contents: read
  actions: read # to find the last night that passed

concurrency: # one review at a time
  group: aristotle-nightly
  cancel-in-progress: false

env:
  # Each repository sets these two. The folder that goes to Aristotle, at most 100 MB packed: "." is all of it.
  FOLDER: .
  # The code to review, from that folder: a folder or a pattern a line. Leave tests out, as they cost the same. One that
  # matches no C, C++, Rust or Verilog file in git ends the night with exit code 2.
  CODE: |
    src/

jobs:
  review:
    runs-on: ubuntu-24.04
    environment: aristotle # holds the key; its rule lets only main use it
    timeout-minutes: 200
    env:
      # Release 3.12.0 of the CLI, by its digest, so that nothing else runs with the key.
      IMAGE: ghcr.io/harmonic-ai/aristotle@sha256:e4b895c8c8556acec9a2fca5d909c79c1e956ecac356f17b1e7273667d97c67d
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0 # the review needs the commit it compares with
          persist-credentials: false

      - name: Find what changed since the last night that passed
        id: range
        env:
          GH_TOKEN: ${{ github.token }}
          SINCE: ${{ inputs.since }}
        run: |
          workflow="${GITHUB_WORKFLOW_REF%%@refs/*}"
          # This workflow's finished runs on this branch, newest first: "<conclusion> <commit> <url> <start>".
          # Not those from a chosen commit: they may have left out code that no night has passed.
          runs() {
            gh run list --repo "$GITHUB_REPOSITORY" --workflow "${workflow##*/}" --branch "$GITHUB_REF_NAME" \
              --limit 100 --json conclusion,headSha,url,createdAt,displayTitle "$@" \
              --jq 'map(select(.displayTitle == "Aristotle nightly")) | sort_by(.createdAt) | reverse | .[] | "\(.conclusion) \(.headSha) \(.url) \(.createdAt)"'
          }
          if [ -n "$SINCE" ]; then
            base=$(git rev-parse --verify "$SINCE^{commit}")
            # The review would start where the commit's branch left this one, not at the commit.
            if ! git merge-base --is-ancestor "$base" HEAD; then
              echo "::error::$SINCE isn't in the history of $GITHUB_REF_NAME."
              exit 1
            fi
          else
            finished=$(runs --status completed)
            read -r conclusion commit url _ <<< "$(grep -m1 -E '^(success|failure) ' <<< "$finished" || true)" || true
            if [ "$GITHUB_EVENT_NAME" = schedule ] && [ "$commit" = "$GITHUB_SHA" ]; then
              if [ "$conclusion" = failure ]; then
                echo "::error::No new commits since $url failed. Run the workflow by hand to review again."
                exit 1
              fi
              echo "::notice::No new commits since $url passed."
              echo "skip=true" >> "$GITHUB_OUTPUT"
              exit 0
            fi
            passed=$(runs --status success)
            read -r _ base _ start <<< "$passed" || true
            if [ -z "$base" ]; then
              # No night has passed yet: from where the first night began, a day before it started, as nothing it
              # covered has passed. With no night yet, the past day.
              read -r _ _ _ start <<< "$(tail -n 1 <<< "$finished")" || true
              start=$(date -u -d "${start:-now} 24 hours ago" +%FT%TZ)
            elif ! git merge-base --is-ancestor "$base" HEAD; then
              # Main was rewritten: from main as it stood when the last night that passed started.
              base=
            fi
            if [ -z "$base" ]; then
              base=$(git rev-list -1 --before="$start" HEAD)
              # From the first commit, the review would leave out that commit's code, and pass.
              if [ -z "$base" ]; then
                echo "::error::No commit is older than $start, where the review would start."
                exit 1
              fi
            fi
          fi
          echo "::notice::Reviewing what changed from $base to $GITHUB_SHA."
          echo "base=$base" >> "$GITHUB_OUTPUT"

      # Before the review, as a stop during the pull would find no container to stop, and the review would start.
      - name: Download the CLI
        if: steps.range.outputs.skip != 'true'
        run: docker pull --quiet "$IMAGE"

      # Aristotle's own log says how to trigger each fault it finds, and anyone can read a public repository's
      # logs. So its output stays on the runner, and only counts are printed. The details are in the Aristotle project.
      - name: Review the changed code
        if: steps.range.outputs.skip != 'true'
        env:
          ARISTOTLE_API_KEY: ${{ secrets.ARISTOTLE_API_KEY }}
          BASE: ${{ steps.range.outputs.base }}
        run: |
          # V3 Studio finds the run in Aristotle by this name. GitHub keeps a run's id when it is started again.
          project="${GITHUB_REPOSITORY#*/} nightly $GITHUB_RUN_ID"
          [ "$GITHUB_RUN_ATTEMPT" = 1 ] || project="$project try $GITHUB_RUN_ATTEMPT"
          out="$RUNNER_TEMP/aristotle"
          mkdir -p "$out"
          # Stopped on GitHub, the CLI has to cancel its run, which would go on using credits. GitHub sends INT, then TERM,
          # and ends the job about 10 seconds after the first, so a cancel can still be missed. A second INT would break
          # the CLI's cancelling off, so the handler takes the first signal alone.
          stop() {
            trap '' INT TERM
            stopped=1
            docker kill --signal=INT aristotle > /dev/null || true
          }
          trap stop INT TERM
          # It gets none of GitHub's own variables, as with them it writes the same details to the job's log and summary.
          docker run --rm --name aristotle -e ARISTOTLE_API_KEY -e CI=true -e ARISTOTLE_PATHS="$CODE" \
            -v "$GITHUB_WORKSPACE:/workspace" -v "$out:/out" "$IMAGE" \
            aristotle review --directory "$FOLDER" --scope changed --base-ref "$BASE" \
            --fail-on failure --timeout 180 --junit /out/results.xml --name "$project" \
            > "$out/log" 2>&1 &
          review=$!
          code=0
          wait "$review" || code=$?
          if [ -n "${stopped:-}" ]; then # the signal ended that wait, not the CLI
            code=0
            wait "$review" || code=$?
          fi
          # Its error would go to the log, and end the step before the exit code's message.
          if [ -s "$out/results.xml" ]; then
            python3 -I - "$out/results.xml" 2> /dev/null <<'PY' || echo "::warning::The JUnit report couldn't be read."
          import sys, xml.etree.ElementTree as ET
          cases = list(ET.parse(sys.argv[1]).getroot().iter("testcase"))
          n = lambda tag: sum(c.find(tag) is not None for c in cases)
          print(f"Properties: {len(cases)}. Refuted: {n('failure')}. Errors: {n('error')}. No result: {n('skipped')}.")
          PY
          fi
          case "$code" in
            0) echo "::notice::The review finished and refuted nothing." ;;
            1) echo "::error::The review found something to look at. See the Aristotle project \"$project\"." ;;
            *) echo "::error::The review didn't finish (exit code $code). See the Aristotle project \"$project\", if it started." ;;
          esac
          exit "$code"
```
