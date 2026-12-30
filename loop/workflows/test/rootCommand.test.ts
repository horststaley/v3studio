import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as Workflows from "../../../apps/server/src/workflows/Workflows.ts";
import { readSignedQuestion } from "../../../packages/client-runtime/src/signedAnswer.ts";
import { rootBody } from "../lib/rootCard.ts";
import { world as studio } from "./dispatcher-harness.ts";

const TIMEOUT = 60_000;
const INPUT = {
  does: "Restarts the made-up service.",
  reason: "Its settings changed.",
  command: ["./fix.sh", "a b"],
  scripts: [{ name: "fix.sh", text: "systemctl restart example.service" }],
  minutes: 5,
};
/** What sudo may say before it does as it is told. */
const WARNING = "sudo: unable to resolve host example: Name or service not known\n";
let starts = 0;
const PHONE = { label: "phone", sessionId: "phone" };
type Service = Workflows.Workflows["Service"];

const ran = (result: string, output = "") => ({
  out: `Reading\nRESULT ${result}\nLOG /var/lib/x/output\nOUTPUT\n${output}`,
});

interface Said {
  readonly out?: string;
  readonly err?: string;
  readonly code?: number;
}

/** A test V3 Studio whose `sudo` gives these answers, each once and then the last. */
const setup = (...answers: ReadonlyArray<Said>) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "loop-root-"));
  const at = (name: string) => NodePath.join(folder, name);
  const put = ({ out = "", err = "", code = 0 }: Said, nth: number) => {
    NodeFS.writeFileSync(at(`${nth + 1}.out`), out);
    NodeFS.writeFileSync(at(`${nth + 1}.err`), err);
    NodeFS.writeFileSync(at(`${nth + 1}.code`), String(code));
  };
  answers.forEach(put);
  NodeFS.writeFileSync(at("calls"), "");
  NodeFS.writeFileSync(
    at("sudo"),
    `#!/bin/sh
cd "${folder}" && echo "$*" >>calls && n=$(wc -l <calls)
[ -e "$n.out" ] || n=${answers.length}
cat "$n.out"; cat "$n.err" >&2; exit "$(cat "$n.code")"
`,
    { mode: 0o755 },
  );
  const path = process.env["PATH"];
  process.env["PATH"] = `${folder}:${path}`;
  const w = studio(undefined);
  const calls = () => NodeFS.readFileSync(at("calls"), "utf8").split("\n").filter(Boolean);
  const ended = (workflows: Service, runId: string) =>
    workflows
      .waitFor(runId, (run) => run.endedAt !== null || run.status === "paused")
      .pipe(Effect.timeout("30 seconds"));
  return {
    ...w,
    calls,
    /** Changes the last answer, the one that repeats. */
    now: (said: Said) => put(said, answers.length - 1),
    ended,
    serve: <A, E>(body: (workflows: Service) => Effect.Effect<A, E, Workflows.Workflows>) =>
      w.serve(
        Effect.flatMap(Workflows.Workflows, body),
        NodePath.join(import.meta.dirname, "rooting.ts"),
      ),
    /** Starts a run, and waits until it asks or has ended. */
    begin: Effect.fn("test.begin")(function* (workflows: Service, input: object) {
      const { runId } = yield* workflows.start(
        "loop-root-command",
        { ...INPUT, ...input },
        { idempotencyKey: `root-${++starts}` },
      );
      yield* workflows
        .waitFor(runId, (run) => run.endedAt !== null || run.detail === "root")
        .pipe(Effect.timeout("30 seconds"));
      return runId;
    }),
    answer: Effect.fn("test.answer")(function* (workflows: Service, runId: string, choice: string) {
      const [question] = (yield* workflows.get(runId)).questions;
      // The warden alone checks a signature; V3 Studio only wants one beside a Yes.
      const signedAt = `${DateTime.formatIso(yield* DateTime.now).slice(0, 19)}Z`;
      const signature = choice === "No" ? {} : { signature: "30".repeat(70), signedAt };
      const asking = question!.asking!;
      yield* workflows.answer(runId, "root", { choice, asking, ...signature }, PHONE);
      return question!;
    }),
    run: <A, E>(body: Parameters<typeof w.run<A, E>>[0]) =>
      w.run(Effect.andThen(w.migrate, body)).finally(() => {
        process.env["PATH"] = path;
        NodeFS.rmSync(folder, { recursive: true, force: true });
      }),
  };
};

/** A run to its end for each of these answers to its card; root's command as `sudo` answers. */
const whole = async (choices: ReadonlyArray<string>, ...answers: ReadonlyArray<Said>) => {
  const s = setup(...answers);
  return s.run(
    s.serve((workflows) =>
      Effect.forEach(
        choices,
        Effect.fn(function* (choice) {
          const id = yield* s.begin(workflows, {});
          const question = yield* s.answer(workflows, id, choice);
          yield* s.ended(workflows, id);
          return { id, question, ...(yield* workflows.get(id)), calls: s.calls() };
        }),
      ),
    ),
  );
};

describe("one command as root", () => {
  it(
    "shows all of it on one card, and gives root the run's id alone",
    async () => {
      const [read] = await whole(["Run it"], ran("success 0", "one\ntwo\n"));
      const command = {
        does: INPUT.does,
        reason: INPUT.reason,
        machine: NodeOS.hostname(),
        words: INPUT.command,
        scripts: INPUT.scripts,
        minutes: 5,
      };
      expect(read!.question.request).toMatchObject({ kind: "root", choices: ["Run it", "No"] });
      // A phone can show and sign it as it is.
      expect(readSignedQuestion(read!.question)?.body).toBe(rootBody(command));
      expect((read!.question.request as { data: unknown }).data).toEqual({
        command,
        body: rootBody(command),
      });
      expect(read!.calls).toEqual([`-n /usr/local/sbin/v3studio-root run ${read!.id}`]);
      expect(read!.run.result).toEqual({
        state: "ran",
        ok: true,
        text: "It ran and ended without an error.",
        output: "one\ntwo\n",
        log: "/var/lib/x/output",
      });
      expect(read!.steps.find(({ name }) => name === "run")).toMatchObject({
        points: ["one", "two"],
      });
    },
    TIMEOUT,
  );

  it(
    "says how it ended",
    async () => {
      const ends = {
        "exit-code 3": "exit status 3",
        "timeout TERM": "stopped after 5 minutes",
        "signal KILL": "signal KILL ended it",
        "success TERM": "signal TERM ended it",
        "oom-kill KILL": "memory ran out",
        "resources ": "Systemd calls it resources.",
        unknown: "never started again",
      };
      const runs = await whole(
        Object.keys(ends).map(() => "Run it"),
        ...Object.keys(ends).map((result) => ran(result)),
      );
      for (const [nth, text] of Object.values(ends).entries()) {
        expect(runs[nth]!.run.result).toMatchObject({ state: "ran", ok: false });
        expect(runs[nth]!.run.detail).toContain(text);
      }
    },
    TIMEOUT,
  );

  it(
    "asks root for nothing on a No",
    async () => {
      const [read] = await whole(["No"], ran("success 0"));
      expect(read!.calls).toEqual([]);
      expect(read!.run.result).toEqual({ state: "declined", text: "Nothing ran: you said no." });
    },
    TIMEOUT,
  );

  it(
    "says why nothing ran, and never says so when it can't tell",
    async () => {
      const refused: ReadonlyArray<readonly [Said, string]> = [
        [
          {
            err: `loop-warden: question "root" was answered from session "x", which isn't one of the owner's confirmed sessions\nv3studio-root: the warden didn't find a Yes to run; nothing ran\n`,
          },
          "a device that the server's owner has confirmed.",
        ],
        [
          {
            err: "loop-warden: the Yes was not given in the last 15 minutes\nv3studio-root: the warden didn't find a Yes to run; nothing ran\n",
          },
          "the Yes was not given in the last 15 minutes.",
        ],
        [
          { err: "v3studio-root: the card names another server; nothing ran\n" },
          "the card names another server.",
        ],
        [{ err: "sudo: a password is required\n" }, "a password is required."],
        [{ err: "sudo: v3studio-root: command not found\n" }, "v3studio-root: command not found."],
        [{ err: `${WARNING}v3studio-root: odd; nothing ran\n` }, "odd."],
      ];
      const runs = await whole(
        [...refused, ""].map(() => "Run it"),
        ...refused.map(([said]) => ({ ...said, code: 1 })),
        { err: `${WARNING}v3studio-root: odd\n`, code: 1 },
      );
      for (const [nth, [, why]] of refused.entries()) {
        expect(runs[nth]!.run.result).toMatchObject({
          state: "declined",
          text: expect.stringMatching(new RegExp(`^Nothing ran: .*${why.replaceAll(".", "\\.")}$`)),
        });
      }
      const last = runs.at(-1)!;
      expect(last.run.result).toEqual({
        state: "unknown",
        text: expect.stringContaining(
          `didn't say whether it started. If it did, its log is /var/lib/v3studio-root/runs/${last.id}/output.`,
        ),
        said: `${WARNING}v3studio-root: odd`,
      });
      expect(last.calls.filter((call) => call.endsWith(last.id))).toHaveLength(3);
    },
    TIMEOUT,
  );

  it(
    "asks again when root's command was cut short, or lost to one that started at the same moment",
    async () => {
      const [read] = await whole(
        ["Run it"],
        { err: "Failed to start transient service unit: it was already loaded.\n", code: 1 },
        { out: "RESULT busy\n", code: 4 },
        { code: 137 },
        ran("success 0"),
      );
      expect(read!.calls).toHaveLength(4);
      expect(read!.run.result).toMatchObject({ state: "ran", ok: true });
    },
    TIMEOUT,
  );

  it(
    "gives up on a command that another one keeps from starting",
    async () => {
      const [read] = await whole(["Run it"], { out: "RESULT busy\n", code: 4 });
      expect(read!.calls).toHaveLength(3);
      expect(read!.run.result).toMatchObject({
        state: "declined",
        text: expect.stringContaining("another command was at work"),
      });
    },
    TIMEOUT,
  );

  it(
    "waits for one that is at work, however often it has to look",
    async () => {
      const going = { out: "RESULT going\n", code: 4 };
      const [read] = await whole(["Run it"], going, going, going, going, ran("success 0"));
      expect(read!.calls).toHaveLength(5);
      expect(read!.run.result).toMatchObject({ state: "ran", ok: true });
    },
    TIMEOUT,
  );

  it(
    "after a restart of the server it asks root again how the same run went",
    async () => {
      const s = setup({ out: "RESULT going\n", code: 4 });
      const read = await s.run(
        Effect.gen(function* () {
          const id = yield* s.serve(
            Effect.fn(function* (workflows) {
              const begun = yield* s.begin(workflows, {});
              yield* s.answer(workflows, begun, "Run it");
              yield* Effect.promise(() => expect.poll(s.calls).not.toHaveLength(0));
              return begun;
            }),
          );
          const before = s.calls().length;
          s.now(ran("success 0"));
          return yield* s.serve(
            Effect.fn(function* (workflows) {
              yield* s.ended(workflows, id);
              return { id, before, calls: s.calls(), run: (yield* workflows.get(id)).run };
            }),
          );
        }),
      );
      expect(read.run.result).toMatchObject({ state: "ran", ok: true });
      expect(read.calls.length).toBeGreaterThan(read.before);
      expect(new Set(read.calls)).toEqual(
        new Set([`-n /usr/local/sbin/v3studio-root run ${read.id}`]),
      );
    },
    TIMEOUT,
  );

  it(
    "puts up no card for what it can't show whole",
    async () => {
      const s = setup(ran("success 0"));
      const read = await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const id = yield* s.begin(workflows, {
              does: "Restarts it.\nrun-2  completed",
              command: ["echo", "x".repeat(1000)],
            });
            return { ...(yield* workflows.get(id)), calls: s.calls() };
          }),
        ),
      );
      expect(read.run.status).toBe("stopped");
      expect(read.run.detail).toContain("300 characters at most");
      expect(read.run.title).not.toContain("run-2");
      expect(read.questions).toEqual([]);
      expect(read.calls).toEqual([]);
    },
    TIMEOUT,
  );
});
