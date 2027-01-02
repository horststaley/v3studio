import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { PICTURE_MAX_BYTES } from "./picturePng.ts";
import { makePng, pngChunk } from "./picturePng.testkit.ts";
import * as WorkflowPictures from "./WorkflowPictures.ts";

const COMMIT = "a".repeat(40);
const step = {
  runId: "run-1",
  step: "build",
  threadId: "thread-1",
  role: "builder",
  commit: COMMIT,
} as const;

const withPictures = <A, E>(
  use: Effect.Effect<
    A,
    E,
    | WorkflowPictures.WorkflowPictures
    | SqlClient.SqlClient
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-workflow-pictures-",
    });
    // Only what the pictures read of the workflow store's runs and steps.
    const runs = Layer.effectDiscard(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE workflow_runs (run_id TEXT PRIMARY KEY, ended_at TEXT)`;
        yield* sql`INSERT INTO workflow_runs VALUES ('run-1', NULL), ('run-2', NULL)`;
        yield* sql`CREATE TABLE workflow_steps (
          run_id TEXT, name TEXT, started_at TEXT, ended_at TEXT
        )`;
        yield* sql`
          INSERT INTO workflow_steps VALUES ('run-1', 'build', '1970-01-01T00:00:00.000Z', NULL)
        `;
      }),
    );
    return yield* Effect.provide(
      use,
      Layer.effect(WorkflowPictures.WorkflowPictures, WorkflowPictures.make).pipe(
        Layer.provideMerge(runs),
        Layer.provideMerge(
          NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") }),
        ),
        Layer.provideMerge(ServerConfig.layerTest(directory, path.join(directory, "t3"))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const slot = Effect.fn("test.slot")(function* (
  input: Partial<WorkflowPictures.PictureSlotsInput> = {},
  caption = "The home screen",
) {
  const pictures = yield* WorkflowPictures.WorkflowPictures;
  const given = yield* pictures.slots({
    ...step,
    pictures: [{ caption, view: "wide light" }],
    ...input,
  });
  assert.isTrue(given.ok);
  return given.ok ? given.tokens[0]! : "";
});

const send = (token: string, bytes: Uint8Array | null, declared?: number) =>
  WorkflowPictures.WorkflowPictures.pipe(
    Effect.flatMap((pictures) =>
      pictures.upload(token, declared ?? bytes?.length, Effect.succeed(bytes)),
    ),
  );

const stepOf = (runId: string, name: string) =>
  WorkflowPictures.WorkflowPictures.pipe(
    Effect.flatMap((pictures) => pictures.ofRun(runId)),
    Effect.map((steps) => steps.get(name)),
  );

it.effect("keeps a picture without its metadata, with who took it, its commit and when", () =>
  withPictures(
    Effect.gen(function* () {
      const token = yield* slot();
      assert.match(token, /^[0-9a-f]{64}$/);
      const png = makePng(3, 2, { before: [pngChunk("tEXt", Buffer.from("Author\0someone"))] });
      const kept = yield* send(token, png);
      assert.deepStrictEqual(kept, { status: 201, text: 'Kept "The home screen" (3×2).\n' });
      const shown = yield* stepOf("run-1", "build");
      assert.strictEqual(shown?.refused, undefined);
      const [picture] = shown?.pictures ?? [];
      assert.deepInclude(picture, {
        caption: "The home screen",
        view: "wide light",
        role: "builder",
        commit: COMMIT,
        takenAt: "1970-01-01T00:00:00.000Z",
        width: 3,
        height: 2,
      });
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const file = resolveAttachmentPathById({
        attachmentsDir,
        attachmentId: picture!.attachmentId,
      });
      assert.match(file ?? "", /\.png$/);
      const bytes = Buffer.from(yield* (yield* FileSystem.FileSystem).readFile(file!));
      assert.isTrue(bytes.equals(Buffer.from(makePng(3, 2))));
      assert.isTrue(picture!.attachmentId.startsWith("thread-1-"));
    }),
  ),
);

it.effect("refuses each kind of bad upload, says why, and shows one line on the step", () =>
  withPictures(
    Effect.gen(function* () {
      const used = yield* slot();
      assert.strictEqual((yield* send(used, makePng(1, 1))).status, 201);
      // Sent again and again, it is refused each time but recorded once.
      for (let i = 0; i < 3; i++) {
        assert.deepStrictEqual(yield* send(used, makePng(1, 1)), {
          status: 410,
          text: "Refused: sent to an address already used.\n",
        });
      }
      assert.deepStrictEqual(yield* send(yield* slot(), Buffer.from("GIF89a")), {
        status: 422,
        text: "Refused: not a PNG.\n",
      });
      // Too big by its Content-Length, so none of it is read.
      const declared = Math.round(6.1 * 1024 * 1024);
      assert.deepStrictEqual(yield* send(yield* slot(), null, declared), {
        status: 413,
        text: "Refused: too big (6.1 MB, the limit is 4 MB).\n",
      });
      // Too big as it arrived, with no Content-Length.
      const big = new Uint8Array(PICTURE_MAX_BYTES + 1);
      const pictures = yield* WorkflowPictures.WorkflowPictures;
      assert.strictEqual(
        (yield* pictures.upload(yield* slot(), undefined, Effect.succeed(big))).status,
        413,
      );
      assert.deepStrictEqual(
        yield* send(yield* slot(), makePng(5000, 1, { idat: Buffer.from("x") })),
        {
          status: 422,
          text: "Refused: too large (5000×1 px, the limit is 4,096×16,384 px).\n",
        },
      );
      // A body that stopped before its end.
      assert.strictEqual(
        (yield* pictures.upload(yield* slot(), 100, Effect.fail("closed"))).status,
        422,
      );
      const late = yield* slot();
      yield* TestClock.adjust(Duration.minutes(11));
      for (let i = 0; i < 2; i++) {
        assert.deepStrictEqual(yield* send(late, makePng(1, 1)), {
          status: 410,
          text: "Refused: sent to an address that had expired.\n",
        });
      }
      // An address never given names no step, so nothing is recorded.
      assert.strictEqual((yield* send("0".repeat(64), makePng(1, 1))).status, 404);
      const shown = yield* stepOf("run-1", "build");
      assert.strictEqual(shown?.pictures.length, 1);
      assert.strictEqual(
        shown?.refused,
        "7 pictures refused: 2 too big (the limit is 4 MB), one too large (5000×1 px, the limit is 4,096×16,384 px), one not a PNG, one sent to an address already used, one sent to an address that had expired, one never arrived whole",
      );
    }),
  ),
);

it.effect("keeps 24 pictures a step and 120 a run, and refuses one past either", () =>
  withPictures(
    Effect.gen(function* () {
      const pictures = yield* WorkflowPictures.WorkflowPictures;
      const many = (n: number) =>
        Array.from({ length: n }, (_, i) => ({ caption: `Screen ${i}`, view: "wide" }));
      const tooMany = yield* pictures.slots({ ...step, pictures: many(25) });
      assert.deepStrictEqual(tooMany, {
        ok: false,
        why: "This step keeps 0 pictures and may keep 24: ask for 24 at most.",
      });
      const given = yield* pictures.slots({ ...step, pictures: many(23) });
      assert.isTrue(given.ok);
      if (!given.ok) return;
      for (const token of given.tokens) {
        assert.strictEqual((yield* send(token, makePng(1, 1))).status, 201);
      }
      // Two addresses for the last place, both used: the second is one past the limit.
      const last = [yield* slot(), yield* slot()];
      assert.strictEqual((yield* send(last[0]!, makePng(1, 1))).status, 201);
      assert.deepStrictEqual(yield* send(last[1]!, makePng(1, 1)), {
        status: 422,
        text: "Refused: past the 24 a step may keep.\n",
      });
      assert.deepStrictEqual(yield* pictures.slots({ ...step, pictures: many(1) }), {
        ok: false,
        why: "This step keeps 24 pictures and may keep 24: ask for 0 at most.",
      });
      const shown = yield* stepOf("run-1", "build");
      assert.strictEqual(shown?.pictures.length, 24);
      assert.strictEqual(shown?.refused, "1 picture refused: past the 24 a step may keep");
      // The run's other steps fill it to 120.
      const sql = yield* SqlClient.SqlClient;
      for (let i = 0; i < 95; i++) {
        yield* sql`
          INSERT INTO workflow_pictures
            (attachment_id, run_id, step, role, caption, view, width, height, taken_at)
          VALUES (${`other-${i}`}, 'run-1', ${`review/${i % 4}`}, 'reviewer', 'x', 'wide', 1, 1, '1970')
        `;
      }
      const other = { ...step, step: "review/9", role: "reviewer" };
      const one = yield* slot(other);
      const two = yield* slot(other);
      assert.strictEqual((yield* send(one, makePng(1, 1))).status, 201);
      assert.deepStrictEqual(yield* send(two, makePng(1, 1)), {
        status: 422,
        text: "Refused: past the 120 a run may keep.\n",
      });
      assert.deepStrictEqual(yield* pictures.slots({ ...other, pictures: many(1) }), {
        ok: false,
        why: "This run keeps 120 pictures and may keep 120: ask for 0 at most.",
      });
    }),
  ),
);

it.effect("leaves no file behind when its row can't be written", () =>
  withPictures(
    Effect.gen(function* () {
      const token = yield* slot();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE workflow_pictures`;
      assert.strictEqual((yield* send(token, makePng(1, 1))).status, 500);
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const files = (yield* fileSystem.exists(attachmentsDir))
        ? yield* fileSystem.readDirectory(attachmentsDir)
        : [];
      assert.deepStrictEqual(
        files.filter((name) => name.endsWith(".png")),
        [],
      );
    }),
  ),
);

it.effect("gives no addresses for a run this machine doesn't keep", () =>
  withPictures(
    Effect.gen(function* () {
      const pictures = yield* WorkflowPictures.WorkflowPictures;
      assert.deepStrictEqual(
        yield* pictures.slots({
          ...step,
          runId: "run-elsewhere",
          pictures: [{ caption: "a", view: "b" }],
        }),
        { ok: false, why: "This step's run isn't on this machine." },
      );
    }),
  ),
);

it.effect("keeps no picture sent to an address its step has ended since", () =>
  withPictures(
    Effect.gen(function* () {
      const pictures = yield* WorkflowPictures.WorkflowPictures;
      const sql = yield* SqlClient.SqlClient;
      const early = yield* slot();
      const slow = yield* slot();
      const kept = yield* slot();
      yield* TestClock.adjust(Duration.minutes(1));
      const end = sql`UPDATE workflow_steps SET ended_at = '1970-01-01T00:01:00.000Z'`;
      // The step ends while its picture is still arriving.
      assert.deepStrictEqual(
        yield* pictures.upload(slow, undefined, Effect.as(end, makePng(1, 1))),
        { status: 410, text: "Refused: sent after the step ended.\n" },
      );
      assert.strictEqual((yield* send(early, makePng(1, 1))).status, 410);
      assert.deepStrictEqual(yield* stepOf("run-1", "build"), {
        pictures: [],
        refused: "2 pictures refused: 2 sent after the step ended",
      });
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const files = yield* (yield* FileSystem.FileSystem).readDirectory(attachmentsDir);
      assert.deepStrictEqual(
        files.filter((name) => name.endsWith(".png")),
        [],
      );
      // The owner writes in the ended step's thread, and its agent takes one more.
      yield* TestClock.adjust(Duration.minutes(1));
      assert.strictEqual((yield* send(yield* slot(), makePng(1, 1))).status, 201);
      // The step runs again, which clears its end: only the addresses of this try work.
      yield* TestClock.adjust(Duration.minutes(1));
      yield* sql`UPDATE workflow_steps SET started_at = '1970-01-01T00:03:00.000Z', ended_at = NULL`;
      assert.strictEqual((yield* send(kept, makePng(1, 1))).status, 410);
      assert.strictEqual((yield* send(yield* slot(), makePng(1, 1))).status, 201);
    }),
  ),
);

it.effect("keeps a step's own pictures in place of those it kept from there before", () =>
  withPictures(
    Effect.gen(function* () {
      const pictures = yield* WorkflowPictures.WorkflowPictures;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* send(yield* slot(), makePng(2, 1));
      const given = (commit: string, captions: ReadonlyArray<string>) => ({
        from: "iPhone check",
        commit,
        pictures: captions.map((caption) => ({ caption, view: "dark", png: makePng(3, 2) })),
      });
      const first = given(COMMIT, ["Chats", "Settings"]);
      const damaged = { caption: "Damaged", view: "dark", png: Buffer.from("not a picture") };
      const big = { ...damaged, png: new Uint8Array(PICTURE_MAX_BYTES + 1) };
      assert.strictEqual(
        yield* pictures.keep("run-1", "pictures/1/check", {
          ...first,
          pictures: [damaged, big, ...first.pictures],
        }),
        2,
      );
      assert.deepInclude((yield* stepOf("run-1", "pictures/1/check"))?.pictures[0], {
        caption: "Chats",
        view: "dark",
        role: "iPhone check",
        commit: COMMIT,
        width: 3,
        height: 2,
      });
      const newer = "b".repeat(40);
      yield* pictures.keep("run-1", "pictures/2/check", given(newer, ["Chats again"]));
      assert.strictEqual(yield* stepOf("run-1", "pictures/1/check"), undefined);
      assert.deepStrictEqual(
        (yield* pictures.seen("run-1")).pictures.map(({ role, commit }) => [role, commit]),
        [
          ["builder", COMMIT],
          ["iPhone check", newer],
        ],
      );
      // The builder's, and the newest from the check.
      assert.lengthOf(yield* fileSystem.readDirectory(attachmentsDir), 2);
      assert.strictEqual(yield* pictures.keep("run-1", "pictures/3/check", given(newer, [])), 0);
      assert.lengthOf((yield* pictures.seen("run-1")).pictures, 1);
      const many = Array.from({ length: 30 }, (_, n) => `Page ${n}`);
      assert.strictEqual(yield* pictures.keep("run-1", "pictures/4/check", given(newer, many)), 24);
    }),
  ),
);

it.effect("leaves no file of a step's own pictures behind when they can't be kept", () =>
  withPictures(
    Effect.gen(function* () {
      const pictures = yield* WorkflowPictures.WorkflowPictures;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE workflow_pictures`;
      const png = makePng(1, 1);
      const given = { from: "check", commit: COMMIT, pictures: [{ caption: "a", view: "b", png }] };
      const kept = yield* Effect.exit(pictures.keep("run-1", "check", given));
      assert.strictEqual(kept._tag, "Failure");
      const files = yield* (yield* FileSystem.FileSystem).readDirectory(attachmentsDir);
      assert.lengthOf(files, 0);
    }),
  ),
);

it.effect("notes no view at all when it can't note whose pictures it was of", () =>
  withPictures(
    Effect.gen(function* () {
      const pictures = yield* WorkflowPictures.WorkflowPictures;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TRIGGER full BEFORE INSERT ON workflow_pictures_shown
        BEGIN SELECT RAISE(ABORT, 'no room'); END
      `;
      const noted = yield* Effect.exit(pictures.viewed("run-1", "review/1/kimi", ["build"]));
      assert.strictEqual(noted._tag, "Failure");
      assert.deepStrictEqual((yield* pictures.seen("run-1")).viewed, []);
    }),
  ),
);

it.effect("shows a reviewer the run's other steps' pictures, newest first", () =>
  withPictures(
    Effect.gen(function* () {
      const pictures = yield* WorkflowPictures.WorkflowPictures;
      for (const caption of ["First", "Second", "Third"]) {
        yield* send(yield* slot({}, caption), makePng(2, 1));
        yield* TestClock.adjust(Duration.seconds(1));
      }
      yield* send(yield* slot({ step: "review/1/kimi", role: "reviewer" }, "Own"), makePng(1, 1));
      yield* send(yield* slot({ runId: "run-2" }, "Another run's"), makePng(1, 1));
      const seen = yield* pictures.toView({
        runId: "run-1",
        notStep: "review/1/kimi",
        skip: 1,
        limit: 4,
      });
      assert.strictEqual(seen.total, 3);
      assert.deepStrictEqual(
        seen.pictures.map((picture) => [picture.step, picture.caption, picture.png.length > 0]),
        [
          ["build", "Second", true],
          ["build", "First", true],
        ],
      );
      const narrowed = yield* pictures.toView({
        runId: "run-1",
        notStep: "build",
        step: "review/1/kimi",
        skip: 0,
        limit: 4,
      });
      assert.deepStrictEqual(
        narrowed.pictures.map((picture) => picture.caption),
        ["Own"],
      );
    }),
  ),
);

it.effect(
  "tells a run which steps were shown its pictures, and its watchers of each kept or refused",
  () =>
    withPictures(
      Effect.scoped(
        Effect.gen(function* () {
          const pictures = yield* WorkflowPictures.WorkflowPictures;
          const told = yield* PubSub.subscribe(pictures.changes);
          yield* send(yield* slot(), makePng(1, 1));
          yield* send(yield* slot({ runId: "run-2" }), Buffer.from("GIF89a"));
          // An address no one gave changes nothing.
          yield* send("f".repeat(64), makePng(1, 1));
          assert.deepStrictEqual(yield* PubSub.takeUpTo(told, 10), ["run-1", "run-2"]);
          yield* pictures.viewed("run-1", "review/1/kimi", ["build"]);
          yield* pictures.viewed("run-1", "review/1/kimi", ["build", "pictures/1/check"]);
          yield* pictures.viewed("run-2", "review/1/glm", ["build"]);
          assert.deepStrictEqual(yield* pictures.seen("run-1"), {
            pictures: [{ step: "build", role: "builder", commit: COMMIT }],
            viewed: ["review/1/kimi"],
            shown: [
              { step: "review/1/kimi", of: "build" },
              { step: "review/1/kimi", of: "pictures/1/check" },
            ],
          });
          // Gone with its run, like its pictures.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM workflow_runs WHERE run_id = 'run-1'`;
          yield* pictures.sweep;
          assert.deepStrictEqual(yield* pictures.seen("run-1"), {
            pictures: [],
            viewed: [],
            shown: [],
          });
          assert.deepStrictEqual((yield* pictures.seen("run-2")).viewed, ["review/1/glm"]);
        }),
      ),
    ),
);

it.effect("removes a run's pictures 30 days after it ends, or once it is gone", () =>
  withPictures(
    Effect.gen(function* () {
      const pictures = yield* WorkflowPictures.WorkflowPictures;
      const sql = yield* SqlClient.SqlClient;
      const fileSystem = yield* FileSystem.FileSystem;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      yield* send(yield* slot(), makePng(1, 1));
      yield* send(yield* slot({ runId: "run-2" }), makePng(1, 1));
      yield* send(yield* slot({ runId: "run-2" }), Buffer.from("nope"));
      const fileOf = (runId: string) =>
        stepOf(runId, "build").pipe(
          Effect.map((shown) =>
            resolveAttachmentPathById({
              attachmentsDir,
              attachmentId: shown!.pictures[0]!.attachmentId,
            }),
          ),
        );
      const first = (yield* fileOf("run-1"))!;
      yield* sql`UPDATE workflow_runs SET ended_at = '1970-01-02T00:00:00.000Z' WHERE run_id = 'run-1'`;
      yield* TestClock.adjust(Duration.days(30));
      yield* pictures.sweep;
      assert.strictEqual((yield* stepOf("run-1", "build"))?.pictures.length, 1);
      yield* TestClock.adjust(Duration.days(2));
      yield* pictures.sweep;
      assert.strictEqual(yield* stepOf("run-1", "build"), undefined);
      assert.isFalse(yield* fileSystem.exists(first));
      // Still running, so kept; then deleted, so gone with its refusals.
      assert.strictEqual((yield* stepOf("run-2", "build"))?.pictures.length, 1);
      const second = (yield* fileOf("run-2"))!;
      yield* sql`DELETE FROM workflow_runs WHERE run_id = 'run-2'`;
      yield* pictures.sweep;
      assert.strictEqual(yield* stepOf("run-2", "build"), undefined);
      assert.isFalse(yield* fileSystem.exists(second));
    }),
  ),
);
