// The variables the server's settings give a project's program for paid experiments: what gets
// them, and that nothing else shows them.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { envOf, paid, type Script, SECRET } from "./paid-harness.ts";

const ENVIRONMENT = {
  EXAMPLE_PYTHON: "/srv/example 1/bin/python",
  EXAMPLE_KEY_FILE: `/srv/"example"/$HOME/été`,
};
const ALL = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  LANG: "C.UTF-8",
  HOME: NodeOS.homedir(),
  ...ENVIRONMENT,
};
const LOGS = ["log", "info", "warn", "error", "debug"] as const;

/** All that is logged from now on, as one text. */
const logged = () => {
  const said: Array<string> = [];
  for (const name of LOGS) {
    vi.spyOn(console, name).mockImplementation((...args) => {
      said.push(args.map((one) => (typeof one === "string" ? one : JSON.stringify(one))).join(" "));
    });
  }
  return () => said.join("\n");
};
afterEach(() => {
  vi.restoreAllMocks();
});

const hidden = (text: string) => {
  for (const value of Object.values(ENVIRONMENT)) {
    expect(text).not.toContain(value);
    expect(text).not.toContain(JSON.stringify(value).slice(1, -1));
  }
};

describe("the variables of a project's program", () => {
  it("go to it alone, and show nowhere, also when it fails or can't run", async () => {
    const log = logged();
    const p = paid({}, { environment: ENVIRONMENT });
    const scripts: ReadonlyArray<readonly [Script, string]> = [
      [{ faults: { plan: ["garbage"], go: ["lost"] } }, "completed"],
      [{ failed: "the machine went away" }, "stopped"],
      [{ faults: { bill: ["broken: no Python"] }, lasts: ["bill"] }, "stopped"],
    ];
    await p.run(
      p.first((workflows) =>
        Effect.gen(function* () {
          for (const [script, status] of scripts) {
            p.next(script);
            const id = yield* p.begin(workflows);
            expect((yield* p.ended(workflows, id)).status).toBe(status);
            yield* p.left(workflows, id);
            const commands = new Set(p.calls().map((call) => call.command));
            if (status === "completed") {
              expect(commands).toEqual(new Set(["bill", "plan", "go", "stop"]));
            }
            for (const call of p.calls()) expect(envOf(call)).toEqual(ALL);
          }
          const build = p.buildEnv().join("\n");
          expect(build).toContain("PATH=");
          expect(build).not.toContain("EXAMPLE_");
          hidden(build);
          hidden(yield* p.kept);
          hidden(JSON.stringify(p.turns));
        }),
      ),
    );
    // The log did get what the program wrote.
    expect(log()).toContain(SECRET);
    hidden(log());
  });

  it("are read anew for each call, and nothing but `stop` is asked while they can't be", async () => {
    const log = logged();
    const p = paid({}, { environment: ENVIRONMENT, times: { silent: 1500 } });
    const file = process.env["LOOP_PROJECTS"]!;
    const write = (environment: Readonly<Record<string, string>>) =>
      Effect.sync(() => {
        const settings = JSON.parse(NodeFS.readFileSync(file, "utf8")) as {
          projects: { example: { paid: { environment: unknown } } };
        };
        settings.projects.example.paid.environment = environment;
        NodeFS.writeFileSync(file, JSON.stringify(settings));
      });
    const moved = { ...ENVIRONMENT, EXAMPLE_PYTHON: "/srv/moved/python" };
    await p.run(
      p.first((workflows) =>
        Effect.gen(function* () {
          const id = yield* p.begin(workflows);
          // The fourth call is the first `go`.
          yield* p.during(4, write(moved));
          yield* p.during(6, write({ ...moved, LD_PRELOAD: "/srv/never/shown.so" }));
          expect((yield* p.ended(workflows, id)).status).toBe("stopped");
          yield* p.left(workflows, id);
          const calls = p.calls();
          expect(calls.map((call) => call.command)).toEqual([
            "bill",
            "plan",
            "plan",
            "go",
            "go",
            "go",
            "stop",
            "stop",
          ]);
          for (const call of calls.slice(0, 4)) expect(envOf(call)).toEqual(ALL);
          for (const call of calls.slice(4, 6)) expect(envOf(call)).toEqual({ ...ALL, ...moved });
          for (const call of calls.slice(6)) {
            expect(Object.keys(envOf(call)).sort()).toEqual(["HOME", "LANG", "PATH"]);
          }
        }),
      ),
    );
    expect(log()).toContain("LD_PRELOAD");
    expect(log()).not.toMatch(/never\/shown|srv\/moved/);
    hidden(log());
  });
});
