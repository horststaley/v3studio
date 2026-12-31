import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { Workflows } from "../../../apps/server/src/workflows/Workflows.ts";
import { filesOf, keep, setup, sha } from "./setup-harness.ts";

const TIMEOUT = 60_000;
type Service = Workflows["Service"];
type Setup = Awaited<ReturnType<typeof setup>>;
type World = ReturnType<Setup["world"]>;

const PATH = "loop/Containerfile";
const TEXT = "ARG BASE\nFROM $BASE\nCOPY tools/ /opt/tools/\n";
const warden = { project_image: true };
/** A repository with these files beside its README, on a server that builds image files. */
const having =
  (files: Record<string, string>, next: (world: World) => void = () => {}) =>
  (world: World) => {
    world.github.files = filesOf({ "README.md": "# Engine", ...files });
    world.server.list!["imageFiles"] = true;
    next(world);
  };
const own = having({ [PATH]: TEXT, "tools/Dockerfile": "FROM $BASE" });

/** The branch goes on to the commit `to`, with these files. */
const goOn = (s: Setup, to: string, files: Record<string, string>) =>
  s.say(({ github }) => {
    github.older[github.head] = github.files;
    github.compared[github.head] = "ahead";
    github.head = to;
    // Other files have other hashes.
    github.files = Object.fromEntries(
      Object.entries(filesOf(files)).map(([path, file]) => {
        const same = Object.values(github.older)
          .flatMap((older) => Object.values(older))
          .find(({ text }) => text === file.text);
        return [path, { ...file, sha: same?.sha ?? `${to.slice(0, 38)}${file.sha.slice(-2)}` }];
      }),
    );
  });

/** What is proposed, with these changed. */
const picked = (s: Setup, workflows: Service, change?: Parameters<typeof keep>[1]) =>
  Effect.map(s.propose(workflows), (proposal) => keep(proposal, change));
/** The same from an app that knows of no image files. */
const pickedOnOldApp = (s: Setup, workflows: Service, packages: ReadonlyArray<string>) =>
  Effect.map(picked(s, workflows, { packages }), ({ image: _, ...others }) => others);

const start = Effect.fn("test.start")(function* (
  s: Setup,
  workflows: Service,
  choices: ReturnType<typeof keep>,
) {
  const run = yield* s.begin(workflows, choices);
  yield* s.answer(workflows, run, "Set up");
  return (yield* s.result(workflows, run)).result;
});
const refusedOver = Effect.fn("test.refusedOver")(function* (
  s: Setup,
  workflows: Service,
  choices: ReturnType<typeof keep>,
) {
  const run = yield* s.begin(workflows, choices);
  const { result } = yield* s.result(workflows, run);
  if (result.state !== "refused") throw new Error(`It is ${result.state}`);
  return result.problems;
});
const heldBy = (s: Setup) =>
  s
    .world()
    .server.list!["projects"].find(
      ({ repo }: { readonly repo: string }) => repo === "owner/engine",
    );
const proposed = async (...given: Parameters<typeof setup>) => {
  const s = await setup(...given);
  const proposal = await s.run(s.serve((workflows) => s.propose(workflows)));
  return { ...proposal, prompt: s.prompts[0] };
};
const FOR_IMAGE = "The repository has an image file";

describe("proposing a project's own image file", () => {
  it(
    "picks the one that is made for this, and offers the others",
    async () => {
      const { choices, lists, prompt } = await proposed(own, { warden });
      expect(prompt).toContain(FOR_IMAGE);
      expect(choices.image).toEqual({
        value: { path: PATH, commit: sha("a") },
        why: "The repository has this file for its workspace.",
        by: "rules",
      });
      expect(lists.images).toEqual([
        { path: PATH, commit: sha("a"), inUse: false },
        { path: "tools/Dockerfile", commit: sha("a"), inUse: false },
      ]);
    },
    TIMEOUT,
  );

  it(
    "picks none of other names, and no link",
    async () => {
      const { choices, lists } = await proposed(
        having(
          {
            "web/site.Dockerfile": "FROM a",
            "docs/Containerfile.md": "x",
            "a/Dockerfile.dev": "FROM b",
          },
          (world) => {
            world.github.files[PATH] = { text: "../x", sha: sha("9"), mode: "120000" } as never;
          },
        ),
        { warden },
      );
      expect(choices.image).toMatchObject({ value: null, by: "rules" });
      expect(lists.images?.map(({ path }) => path)).toEqual([
        "a/Dockerfile.dev",
        "web/site.Dockerfile",
      ]);
    },
    TIMEOUT,
  );

  it.each<[string, (world: World) => void, object]>([
    ["the repository has none", having({}), { warden }],
    [
      "the server can't build one",
      (world) => (own(world), delete world.server.list!["imageFiles"]),
      { warden },
    ],
    ["the warden can't show one on a card", own, { warden: { project_tickets: true } }],
  ])(
    "says nothing of them when %s",
    async (_, change, options) => {
      const { choices, lists, prompt } = await proposed(change, options);
      expect(prompt).not.toContain(FOR_IMAGE);
      expect("image" in choices || "images" in lists).toBe(false);
    },
    TIMEOUT,
  );
});

describe("setting up a project with an image file of its own", () => {
  it(
    "shows its text and commit, builds it on the Yes, and a later one only after a new Yes",
    async () => {
      const s = await setup(own, { warden });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const run = yield* s.begin(workflows, keep(yield* s.propose(workflows)));
            const [question] = (yield* workflows.get(run)).questions;
            const { data } = question!.request as unknown as {
              readonly data: { readonly body: string; readonly settings: object };
            };
            expect(data.body).toContain(
              `\n- Image file it is built from: ${PATH}\n- With the files of this commit: ${sha("a")}\n`,
            );
            expect(data.body).toContain(`\`\`\`text\n${TEXT}\n\`\`\``);
            expect(data.body).not.toContain("Ubuntu packages");
            const first = { path: PATH, commit: sha("a") };
            expect(data.settings).toMatchObject({ image: { ...first, text: TEXT } });
            expect(data.settings).not.toHaveProperty("packages");
            expect(s.writes()).toEqual([]);
            yield* s.answer(workflows, run, "Set up");
            expect((yield* s.result(workflows, run)).result).toMatchObject({
              state: "ready",
              parts: expect.arrayContaining([
                { title: "Its workspace", state: "done", text: `It is built from ${PATH}.` },
              ]),
            });
            expect(s.world().server.built).toEqual([first]);
            expect(heldBy(s)).toMatchObject({ image: first, packages: [] });

            // The branch goes on, but not that file: it stays as it is.
            goOn(s, sha("d"), { "README.md": "# New", [PATH]: TEXT });
            const same = yield* s.propose(workflows);
            expect(same.choices.image).toMatchObject({ value: first });
            expect(same.lists.images?.map(({ commit, inUse }) => [commit, inUse])).toEqual([
              [sha("a"), true],
              [sha("d"), false],
            ]);

            // Now the file does. It is proposed, and nothing builds it before the Yes.
            const next = { path: PATH, commit: sha("e") };
            goOn(s, next.commit, { "README.md": "# New", [PATH]: `${TEXT}RUN true\n` });
            const changed = yield* s.propose(workflows);
            expect(changed.choices.image).toMatchObject({
              value: next,
              why: expect.stringContaining("The file changed"),
            });
            const second = yield* s.begin(workflows, keep(changed));
            expect(s.world().server.built).toEqual([first]);
            expect(heldBy(s)).toMatchObject({ image: first });
            yield* s.answer(workflows, second, "Set up");
            expect((yield* s.result(workflows, second)).result.state).toBe("ready");
            expect(s.world().server.built).toEqual([first, next]);

            // An older app says nothing of it.
            const older = yield* pickedOnOldApp(s, workflows, []);
            expect((yield* start(s, workflows, older)).state).toBe("ready");
            expect(heldBy(s)).toMatchObject({ image: next });
            const more = yield* pickedOnOldApp(s, workflows, ["xvfb"]);
            expect(yield* refusedOver(s, workflows, more)).toEqual([
              { choice: "packages", text: expect.stringContaining("Update the app") },
            ]);

            // Back to tools from Ubuntu, of which it gets none.
            const none = yield* picked(s, workflows, { image: null, packages: [] });
            expect((yield* start(s, workflows, none)).state).toBe("ready");
            expect(heldBy(s)).not.toHaveProperty("image");
            expect((yield* s.propose(workflows)).choices.image).toMatchObject({ value: next });
            expect(s.world().server.built).toHaveLength(2);

            // None is none too without a word on tools.
            const again = yield* picked(s, workflows, { image: next });
            expect((yield* start(s, workflows, again)).state).toBe("ready");
            expect(heldBy(s)).toMatchObject({ image: next });
            const { packages: _, ...bare } = yield* picked(s, workflows, { image: null });
            expect((yield* start(s, workflows, bare)).state).toBe("ready");
            expect(heldBy(s)).not.toHaveProperty("image");
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "is told of a build that said much, and finds the file in use among many",
    async () => {
      const path = "services/api/Containerfile";
      const s = await setup(
        having({ [path]: TEXT }, ({ server }) => void (server.build = ["a long log"])),
        { warden },
      );
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const image = { path, commit: sha("a") };
            const choices = yield* picked(s, workflows, { image });
            expect((yield* start(s, workflows, choices)).state).toBe("ready");
            expect(heldBy(s)).toMatchObject({ image });
            const many = Array.from({ length: 25 }, (_, n) => [`Dockerfile.x${n}`, `FROM x${n}`]);
            goOn(s, sha("e"), { ...Object.fromEntries(many), [path]: `${TEXT}RUN true\n` });
            expect((yield* s.propose(workflows)).choices.image).toMatchObject({
              value: { path, commit: sha("e") },
              why: expect.stringContaining("The file changed"),
            });
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it.each(["diverged", "ahead"] as const)(
    "takes the newest commit of another branch picked, which has %s",
    async (status) => {
      const onDev = `${TEXT}RUN true\n`;
      const s = await setup(
        (world) => {
          own(world);
          world.github.heads["dev"] = sha("e");
          world.github.compared[sha("a")] = status;
          world.github.older[sha("e")] = {
            [PATH]: { ...filesOf({ [PATH]: onDev })[PATH]!, sha: sha("8") },
          };
        },
        { warden },
      );
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const choices = yield* picked(s, workflows, { base: "dev" });
            expect(choices.image).toEqual({ path: PATH, commit: sha("a") });
            const run = yield* s.begin(workflows, choices);
            const [question] = (yield* workflows.get(run)).questions;
            const { data } = question!.request as unknown as { readonly data: object };
            const image = { path: PATH, commit: sha("e") };
            expect(data).toMatchObject({ settings: { image: { ...image, text: onDev } } });
            yield* s.answer(workflows, run, "Set up");
            expect((yield* s.result(workflows, run)).result.state).toBe("ready");
            expect(s.world().server.built).toEqual([image]);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "takes the newest commit too when that couldn't be read at first",
    async () => {
      const s = await setup(own, { warden });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const choices = yield* picked(s, workflows);
            goOn(s, sha("e"), { [PATH]: `${TEXT}RUN true\n` });
            s.say(({ github }) => void (github.noTrees = 1));
            expect((yield* start(s, workflows, choices)).state).toBe("ready");
            expect(s.world().server.built).toEqual([{ path: PATH, commit: sha("e") }]);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "finds the one made for this and the one in use in a repository GitHub doesn't list whole",
    async () => {
      const deep = "services/api/Containerfile";
      const s = await setup(
        having(
          { [PATH]: TEXT, [deep]: TEXT, Dockerfile: "FROM a" },
          ({ github }) => void (github.cut = [PATH, deep]),
        ),
        { warden },
      );
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const first = yield* s.propose(workflows);
            expect(first.choices.image).toMatchObject({ value: { path: PATH } });
            expect(first.lists.images?.map(({ path }) => path)).toEqual([PATH, "Dockerfile"]);
            const image = { path: deep, commit: sha("a") };
            expect((yield* start(s, workflows, keep(first, { image }))).state).toBe("ready");
            goOn(s, sha("e"), { [deep]: `${TEXT}RUN true\n` });
            expect((yield* s.propose(workflows)).choices.image).toMatchObject({
              value: { path: deep, commit: sha("e") },
              why: expect.stringContaining("The file changed"),
            });
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "keeps the one in use at its commit only while the branch has that",
    async () => {
      const s = await setup(own, { warden });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const inUse = { path: PATH, commit: sha("a") };
            const choices = yield* picked(s, workflows);
            expect((yield* start(s, workflows, choices)).state).toBe("ready");
            goOn(s, sha("e"), { [PATH]: `${TEXT}RUN true\n` });
            const same = yield* picked(s, workflows, { image: inUse });
            expect((yield* start(s, workflows, same)).state).toBe("ready");
            expect(heldBy(s)).toMatchObject({ image: inUse });
            // Its history was written anew.
            s.say(({ github }) => void (github.compared[sha("a")] = "diverged"));
            expect((yield* start(s, workflows, same)).state).toBe("ready");
            expect(heldBy(s)).toMatchObject({ image: { path: PATH, commit: sha("e") } });
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "keeps the one in use when the one of an unfinished setup is gone from the branch",
    async () => {
      const s = await setup(own, { warden });
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const inUse = { path: PATH, commit: sha("a") };
            const first = yield* picked(s, workflows);
            expect((yield* start(s, workflows, first)).state).toBe("ready");
            s.say(({ server }) => void (server.build = ["the image file couldn't be built: no"]));
            const other = { path: "tools/Dockerfile", commit: sha("a") };
            const second = yield* picked(s, workflows, { image: other });
            expect((yield* start(s, workflows, second)).state).toBe("incomplete");
            expect((yield* s.propose(workflows)).choices.image).toMatchObject({ value: other });
            goOn(s, sha("e"), { [PATH]: TEXT });
            expect((yield* s.propose(workflows)).choices.image).toMatchObject({
              value: inUse,
              why: "What you chose last time isn't possible any more. The project has this already.",
            });
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "refuses, before it asks, a file the branch doesn't have now or that can't be looked up, and one no card can show",
    async () => {
      const s = await setup(
        having(
          {
            "x/Containerfile": "RUN echo ok\nRUN echo `id`",
            "y/Containerfile": "# long\n".repeat(40_000),
          },
          (world) => {
            for (const [digit, status] of [
              ["b", "diverged"],
              ["c", "ahead"],
            ] as const) {
              world.github.compared[sha(digit)] = status;
              world.github.older[sha(digit)] = {
                ...world.github.files,
                ...filesOf({ [PATH]: TEXT }),
              };
            }
          },
        ),
        { warden },
      );
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            for (const [path, commit, says] of [
              [PATH, sha("b"), "The branch doesn't have that file"],
              [PATH, sha("c"), "The branch doesn't have that file"],
              [PATH, sha("f"), "The branch doesn't have that file"],
              [PATH, "main", "The branch doesn't have that file"],
              ["loop/Other", sha("a"), "The branch doesn't have that file"],
              ["x/Containerfile", sha("a"), "Look at its line 2."],
              ["y/Containerfile", sha("a"), "16000"],
            ] as const) {
              const choices = yield* picked(s, workflows, { image: { path, commit } });
              expect(yield* refusedOver(s, workflows, choices)).toEqual([
                { choice: "image", text: expect.stringContaining(says) },
              ]);
            }
            s.say(({ github }) => void (github.compared[sha("a")] = "fails"));
            const image = { path: "x/Containerfile", commit: sha("a") };
            const choices = yield* picked(s, workflows, { image });
            expect(yield* refusedOver(s, workflows, choices)).toEqual([
              { choice: "image", text: expect.stringContaining("Try again in a moment.") },
            ]);
            expect(s.writes()).toEqual([]);
          }),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "refuses one on a server that can't build it",
    async () => {
      const s = await setup(own);
      const problems = await s.run(
        s.serve((workflows) =>
          Effect.flatMap(
            picked(s, workflows, { image: { path: PATH, commit: sha("a") } }),
            (choices) => refusedOver(s, workflows, choices),
          ),
        ),
      );
      expect(problems).toEqual([
        {
          choice: "image",
          text: expect.stringContaining("can't build a workspace from an image file"),
        },
      ]);
    },
    TIMEOUT,
  );

  it.each([
    [
      "the image file changes what has to stay as the workspace has it: /etc/gitconfig",
      {
        choice: "image",
        text: "It couldn't be built. The image file changes what has to stay as the workspace has it: /etc/gitconfig.",
      },
    ],
    [
      "the image file makes a workspace that doesn't start",
      {
        choice: "image",
        text: "It couldn't be built. The image file makes a workspace that doesn't start.",
      },
    ],
    [
      "the image file couldn't be built: it took longer than 120 minutes: Ubuntu's archive couldn't be read",
      {
        choice: undefined,
        text: "It couldn't be built, as Ubuntu's archive, where its packages come from, was out of reach.",
      },
    ],
    [
      "the disk has too little room: this build needs 25 GiB free, and 2 GiB are free",
      {
        choice: undefined,
        text: "It couldn't be built. The server says: the disk has too little room: this build needs 25 GiB free, and 2 GiB are free.",
      },
    ],
  ])(
    "changes nothing when the build says: %s",
    async (says, part) => {
      const s = await setup(
        (world) => {
          own(world);
          world.server.build = [says];
        },
        { warden },
      );
      await s.run(
        s.serve(
          Effect.fn(function* (workflows) {
            const result = yield* start(s, workflows, yield* picked(s, workflows));
            if (!("parts" in result)) throw new Error(`It is ${result.state}`);
            const [first, ...others] = result.parts;
            expect(first).toMatchObject({
              title: "Its workspace",
              state: "missing",
              text: part.text,
            });
            expect(first?.choice).toBe(part.choice);
            expect(others.every(({ state }) => state === "missing")).toBe(true);
            expect(s.writes()).toHaveLength(1);
            expect(heldBy(s)).toBeUndefined();
            // The file is put right on the branch, and the next look takes that one.
            goOn(s, sha("e"), { [PATH]: `${TEXT}RUN true\n` });
            expect((yield* s.propose(workflows)).choices.image).toMatchObject({
              value: { path: PATH, commit: sha("e") },
            });
          }),
        ),
      );
    },
    TIMEOUT,
  );
});
