import { assert, it } from "@effect/vitest";

import { boxStartFailure } from "./boxFailure.ts";
import { makeProviderFailure } from "./failure.ts";

// Each line as `loop/boxes` prints it, with made-up paths whose words must not decide the reason.
it.each([
  [
    `loop-box: the warden refused credentials: run run-1, step "wake/1/0": the step is failed`,
    "its workflow step has already failed",
  ],
  [
    `loop-box: the warden refused credentials: run run-1, step "build": the step is completed`,
    "its workflow step isn't running",
  ],
  [
    `loop-box: the warden refused credentials: run run-1, step "build": the run is paused`,
    "its workflow run is paused",
  ],
  [
    `loop-box: the warden refused credentials: run run-1, step "build": the run is cancelled`,
    "its workflow run is already over",
  ],
  [
    "loop-box: the warden refused credentials",
    "the warden, which guards what the loop's agents may do, refused it",
  ],
  [
    "loop-box: can't reach the warden at /run/proxy/w.sock: Connection refused (os error 111)",
    "the warden, which guards what the loop's agents may do, didn't give a proper answer",
  ],
  [
    "loop-box: can't reach the egress proxy at /run/warden/p.sock: No such file or directory",
    "the loop's proxy, its only way to the internet, didn't let it in",
  ],
  [
    "loop-box: can't get the image registry.test/box:1: podman pull failed: exit status: 125",
    "the system image it runs on couldn't be loaded",
  ],
  [
    "loop-box: can't get the image proxy-tools@sha256:0a1b: podman pull failed: exit status: 125",
    "the system image it runs on couldn't be loaded",
  ],
  [
    "loop-box: /work/warden isn't a worktree of a project the config names",
    "the loop isn't set up to run this kind of agent here",
  ],
  [
    `loop-box: the project example-proxy/shop names no image for the role "planner", so its steps start no box`,
    "the loop isn't set up to run this kind of agent here",
  ],
  [
    "loop-box: the dispatcher's home isn't ready: can't resolve /homes/shop: not found",
    "the folder the dispatcher keeps its files in isn't ready",
  ],
  [
    "loop-box: the repository at /work/proxy is a partial clone: a box's checkout needs all its objects",
    "its copy of the project couldn't be made",
  ],
  [
    "loop-box-relay: can't make the box's checkout: git init failed: exit status: 128",
    "its copy of the project couldn't be made",
  ],
])("says why a box didn't start in plain words: %s", (line, reason) => {
  const message = `This agent's box didn't start: ${reason}. The server's log has the details.`;
  assert.equal(boxStartFailure(`Trying to pull…\n${line}\n`, 125), message);
  // As Codex's process ends, whose thread shows this message.
  const { message: shown } = makeProviderFailure({
    cause: { _tag: "CodexAppServerProcessExitedError", code: 125, stderr: `${line}\n` },
  });
  assert.equal(shown, message);
});

it("keeps a reason it doesn't know, or podman's own, in the log alone", () => {
  for (const line of [
    // Codex's excerpt joins podman's lines when the last names an exit status.
    "Trying to pull… | no such host | Error: starting the box: exit status 1",
    "loop-box: can't read /home/example/.private: Permission denied",
    "Error: statfs /home/example/.private: no such file or directory",
  ]) {
    assert.equal(
      boxStartFailure(line, 125),
      "This agent's box didn't start. The server's log says why.",
    );
  }
});

it("says so when the agent's program couldn't be started in its box", () => {
  const relay = "loop-box-relay: can't start the program: No such file or directory (os error 2)";
  const podman = "Error: crun: executable file not found in $PATH: OCI runtime attempted to run it";
  for (const exitCode of [126, 127]) {
    assert.equal(
      boxStartFailure(relay, exitCode),
      "This agent's box didn't start: the agent's program couldn't be started in it. The server's log has the details.",
    );
    assert.equal(
      boxStartFailure(podman, exitCode),
      "This agent's box didn't start. The server's log says why.",
    );
    assert.isUndefined(boxStartFailure("Error: command not found", exitCode));
  }
});

it("takes no other program's exit for a box's", () => {
  assert.isUndefined(boxStartFailure("loop-box: the warden refused credentials", 1));
  assert.isUndefined(boxStartFailure("warning: loop-box: something", 125));
  assert.isUndefined(boxStartFailure(undefined, 125));
});
