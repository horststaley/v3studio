// The real `v3studio-root`, without its unit: stand-ins for the warden and systemd, and no root.
// `loop/update/tests/root.sh` tries all of it, in a container.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

const PROGRAM = NodePath.join(import.meta.dirname, "../../update/v3studio-root");
const STAND_INS = String.raw`
. "$1"
STATE=$2 RUNS=$2/runs NODE=$3 crash=$4
runuser() { cat "$STATE/warden"; }
systemctl() { if [[ -e $STATE/going ]]; then echo loaded; else echo not-found; fi; }
sha256sum() {
  if [[ $crash == before ]]; then kill -9 $$; fi
  command sha256sum "$@"
}
systemd-run() {
  echo start >>"$STATE/starts"
  if [[ $crash == after ]]; then kill -9 $$; fi
  while [[ $1 != /usr/bin/env ]]; do shift; done
  "$@" >>"$RUNS/$run/output" 2>&1 && echo "success 0" >"$RUNS/$run/ended"
}
eval "$5"
`;
const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const SCRIPT = '#!/bin/bash\nprintf "<%s>" "$@"\necho "$HOME ${ODD:-clean}"\n';

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});
/** A server's state, with what the warden says of run-1. */
const server = (change: object = {}) => {
  const state = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "v3studio-root-"));
  folders.push(state);
  NodeFS.mkdirSync(NodePath.join(state, "runs"));
  const said = {
    machine: NodeOS.hostname(),
    words: ["./show.sh", "a b", "$HOME", "", "it's"],
    scripts: [{ name: "show.sh", text: SCRIPT, sha256: digest(SCRIPT) }],
    minutes: 5,
    ...change,
  };
  NodeFS.writeFileSync(NodePath.join(state, "warden"), JSON.stringify(said));
  const at = (name: string) => NodePath.join(state, name);
  return {
    at,
    run: (crash = "never", what = "inside run-1") => {
      const { stdout, stderr } = NodeChildProcess.spawnSync(
        "/bin/bash",
        ["-c", STAND_INS, "test", PROGRAM, state, process.execPath, crash, what],
        { encoding: "utf8", env: { PATH: process.env["PATH"], ODD: "odd" } },
      );
      return stdout + stderr;
    },
    starts: () =>
      NodeFS.existsSync(at("starts")) ? NodeFS.readFileSync(at("starts"), "utf8").length / 6 : 0,
  };
};
const PRINTED = "<a b><$HOME><><it's>/root clean\n";

describe("root's command", () => {
  it("runs the warden's words and scripts, and tells of it again without another start", () => {
    const s = server();
    const first = s.run();
    expect(first).toBe(`RESULT success 0\nLOG ${s.at("runs/run-1/output")}\nOUTPUT\n${PRINTED}`);
    expect(s.run()).toBe(first);
    expect(s.starts()).toBe(1);
  });

  it("starts nothing twice, whenever it is cut short", () => {
    const noted = server();
    noted.run("after");
    expect(noted.run()).toContain("RESULT unknown\n");
    expect(noted.starts()).toBe(1);

    const early = server();
    early.run("before");
    expect(early.starts()).toBe(0);
    expect(early.run()).toContain("RESULT success 0\n");
    early.run();
    expect(early.starts()).toBe(1);
  });

  it("starts nothing beside another command, and tells its own from it", () => {
    const s = server();
    NodeFS.writeFileSync(s.at("going"), "");
    expect(s.run()).toBe("RESULT busy\n");
    NodeFS.rmSync(s.at("going"));
    s.run("after");
    NodeFS.writeFileSync(s.at("going"), "");
    expect(s.run()).toBe("RESULT going\n");
    expect(s.starts()).toBe(1);
  });

  it("tells how its own ended while another is at work", () => {
    const s = server();
    const first = s.run();
    NodeFS.writeFileSync(s.at("going"), "");
    expect(s.run()).toBe(first);
    // What it says when the other one has the unit too.
    expect(s.run("never", "run=run-1; busy; echo on")).toBe(first);
  });

  it("says that nothing ran only when that is sure", () => {
    const s = server();
    const config = (before: string) => s.run("never", `${before} CONFIG=$STATE/none; read_config`);
    const why = "must be a file only root can change";
    expect(config("run=run-1;")).toMatch(new RegExp(`${why}; nothing ran\n$`));
    expect(config("")).toMatch(new RegExp(`${why}\n$`));
    s.run();
    expect(config("run=run-1;")).toMatch(new RegExp(`${why}\n$`));
  });

  it("can be asked again when it couldn't note the start", () => {
    const s = server();
    expect(s.run("never", "sync() { return 1; }; find() { return 1; }; inside run-1")).toBe(
      "v3studio-root: couldn't note the start; nothing ran\n",
    );
    expect(s.starts()).toBe(0);
    expect(s.run()).toContain("RESULT success 0\n");
    expect(s.starts()).toBe(1);
  });

  it("starts nothing that isn't the card's, or is another server's", () => {
    const script = { name: "show.sh", text: "true", sha256: digest(SCRIPT) };
    for (const [change, why] of [
      [{ scripts: [script] }, "a script isn't the card's; nothing ran"],
      [{ machine: "another-server" }, "the card names another server; nothing ran"],
      [{ minutes: "5; id" }, "nothing ran"],
    ] as const) {
      const s = server(change);
      expect(s.run()).toContain(why);
      expect(s.starts()).toBe(0);
      expect(NodeFS.existsSync(s.at("runs/run-1/started"))).toBe(false);
    }
  });
});
