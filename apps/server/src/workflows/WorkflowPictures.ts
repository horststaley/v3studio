/**
 * A workflow run's pictures. An agent asks for upload addresses with `t3_picture_slots`, and a program in
 * its loop box posts each PNG to one; a step keeps its own, such as a check's, with `keep`. The server
 * checks each and records who took it, the commit and when. The step shows its own, and those refused.
 */
import type { WorkflowStepPicture } from "@t3tools/contracts/workflow";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { createAttachmentId, resolveAttachmentPathById } from "../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import * as ServerConfig from "../config.ts";
import {
  PICTURE_MAX_BYTES,
  PICTURE_MAX_HEIGHT,
  PICTURE_MAX_WIDTH,
  checkPng,
} from "./picturePng.ts";

export const PICTURES_A_STEP = 24;
export const PICTURES_A_RUN = 120;
const PICTURE_SLOT_TTL = Duration.minutes(10);
/** How long pictures are kept after their run ends. */
const PICTURES_KEPT = Duration.days(30);
export const PICTURE_UPLOAD_PATH = "/mcp/pictures";
export const RUN_ELSEWHERE = "This step's run isn't on this machine.";
const SWEEP_EVERY = Duration.hours(1);

export type PictureRefusal =
  | "not-png"
  | "broken"
  | "size"
  | "dimensions"
  | "step-limit"
  | "run-limit"
  | "step-ended"
  | "used"
  | "expired"
  | "unfinished";

export interface PictureSlotsInput {
  readonly runId: string;
  readonly step: string;
  readonly threadId: string;
  readonly role: string;
  readonly commit: string | null;
  readonly pictures: ReadonlyArray<{ readonly caption: string; readonly view: string }>;
}

export type PictureSlots =
  | { readonly ok: true; readonly tokens: ReadonlyArray<string>; readonly expiresAt: string }
  | { readonly ok: false; readonly why: string };

export interface PictureUploadResult {
  readonly status: number;
  readonly text: string;
}

/** What a run's pictures are, for the run itself to decide on: who took each, and who looked. */
export interface PicturesSeen {
  readonly pictures: ReadonlyArray<{
    readonly step: string;
    readonly role: string;
    readonly commit: string | null;
  }>;
  /** The steps that were shown at least one of the run's pictures, by `t3_pictures_view`. */
  readonly viewed: ReadonlyArray<string>;
  /** Whose pictures those were: `step` was shown one of the step `of`. */
  readonly shown: ReadonlyArray<{ readonly step: string; readonly of: string }>;
}

/** Pictures a step has itself, such as those of a check, for the run's page, reviewers and questions. */
export interface PicturesKept {
  /** Who they are from. They take the place of all the run had from there. */
  readonly from: string;
  readonly commit: string;
  readonly pictures: ReadonlyArray<{
    readonly caption: string;
    readonly view: string;
    readonly png: Uint8Array;
  }>;
}

/** A kept picture with its step and its bytes, for a reviewer to look at. */
export interface PictureToView extends WorkflowStepPicture {
  readonly step: string;
  readonly png: Uint8Array;
}

export class WorkflowPictures extends Context.Service<
  WorkflowPictures,
  {
    /** One-time upload addresses' tokens for the step, or why none were given. */
    readonly slots: (input: PictureSlotsInput) => Effect.Effect<PictureSlots>;
    /**
     * Spends `token` and keeps or refuses what `read` gives: at most the most bytes a picture may
     * have and one more, or `null` once the body stopped before its end. `declaredBytes` is the
     * request's Content-Length, which refuses a body too big before any of it is read.
     */
    readonly upload: <E, R>(
      token: string,
      declaredBytes: number | undefined,
      read: Effect.Effect<Uint8Array | null, E, R>,
    ) => Effect.Effect<PictureUploadResult, never, R>;
    /** Each step's pictures and the line on those refused, by step name. */
    readonly ofRun: (
      runId: string,
    ) => Effect.Effect<
      ReadonlyMap<
        string,
        { readonly pictures: ReadonlyArray<WorkflowStepPicture>; readonly refused?: string }
      >
    >;
    /**
     * The run's pictures taken by steps other than `notStep`, newest first: how many there are,
     * and up to `limit` of them after skipping `skip`, with their bytes.
     */
    readonly toView: (input: {
      readonly runId: string;
      readonly notStep: string;
      readonly step?: string | undefined;
      readonly skip: number;
      readonly limit: number;
    }) => Effect.Effect<{
      readonly total: number;
      readonly pictures: ReadonlyArray<PictureToView>;
    }>;
    /**
     * Keeps a step's own pictures, at most the 24 a step may have, and answers how many: one that
     * isn't a whole PNG within the limits is left out. They always find room in the run.
     */
    readonly keep: (runId: string, step: string, given: PicturesKept) => Effect.Effect<number>;
    /** Notes that `step` was shown pictures of its run, taken by the steps `of`. */
    readonly viewed: (
      runId: string,
      step: string,
      of: ReadonlyArray<string>,
    ) => Effect.Effect<void>;
    /** The run's pictures and the steps shown them, as the run reads them. */
    readonly seen: (runId: string) => Effect.Effect<PicturesSeen>;
    /** The run of each picture kept or refused, as it happens, so a page showing it reads it again. */
    readonly changes: PubSub.PubSub<string>;
    /** Removes the pictures of runs that ended over 30 days ago or are gone, and spent slots. */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/workflows/WorkflowPictures") {}

interface SlotRow {
  readonly run_id: string;
  readonly step: string;
  readonly thread_id: string;
  readonly role: string;
  readonly commit_sha: string | null;
  readonly caption: string;
  readonly view: string;
  readonly expires_at: string;
  readonly used_at: string | null;
}

interface PictureRow {
  readonly attachment_id: string;
  readonly step: string;
  readonly role: string;
  readonly commit_sha: string | null;
  readonly caption: string;
  readonly view: string;
  readonly width: number;
  readonly height: number;
  readonly taken_at: string;
}

interface RefusalRow {
  readonly step: string;
  readonly reason: PictureRefusal;
  readonly bytes: number | null;
  readonly width: number | null;
  readonly height: number | null;
}

const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
const LIMIT_MB = megabytes(PICTURE_MAX_BYTES);
const LIMIT_PX = `${PICTURE_MAX_WIDTH.toLocaleString("en")}×${PICTURE_MAX_HEIGHT.toLocaleString("en")} px`;

/** What one refusal, or several of the same kind, were: "too big (6.1 MB, the limit is 4 MB)". */
const refusalWords = (reason: PictureRefusal, rows: ReadonlyArray<RefusalRow>): string => {
  const one = rows.length === 1 ? rows[0]! : undefined;
  switch (reason) {
    case "not-png":
      return one ? "not a PNG" : "not PNGs";
    case "broken":
      return one ? "a damaged PNG" : "damaged PNGs";
    case "size":
      return one?.bytes != null
        ? `too big (${megabytes(one.bytes)}, the limit is ${LIMIT_MB})`
        : `too big (the limit is ${LIMIT_MB})`;
    case "dimensions":
      return one?.width != null && one.height != null
        ? `too large (${one.width}×${one.height} px, the limit is ${LIMIT_PX})`
        : `too large (the limit is ${LIMIT_PX})`;
    case "step-limit":
      return `past the ${PICTURES_A_STEP} a step may keep`;
    case "run-limit":
      return `past the ${PICTURES_A_RUN} a run may keep`;
    case "step-ended":
      return "sent after the step ended";
    case "used":
      return "sent to an address already used";
    case "expired":
      return "sent to an address that had expired";
    case "unfinished":
      return "never arrived whole";
  }
};

const REASON_ORDER: ReadonlyArray<PictureRefusal> = [
  "size",
  "dimensions",
  "not-png",
  "broken",
  "step-limit",
  "run-limit",
  "step-ended",
  "used",
  "expired",
  "unfinished",
];

/** The refusals of an address that no longer works. */
const GONE: ReadonlySet<PictureRefusal> = new Set(["step-ended", "used", "expired"]);

/** "2 pictures refused: one too big (6.1 MB, the limit is 4 MB), one past the 24 a step may keep". */
const refusedLine = (rows: ReadonlyArray<RefusalRow>): string | undefined => {
  if (rows.length === 0) return undefined;
  const parts = REASON_ORDER.flatMap((reason) => {
    const of = rows.filter((row) => row.reason === reason);
    if (of.length === 0) return [];
    const words = refusalWords(reason, of);
    return [rows.length === 1 ? words : `${of.length === 1 ? "one" : of.length} ${words}`];
  });
  return `${rows.length} ${rows.length === 1 ? "picture" : "pictures"} refused: ${parts.join(", ")}`;
};

const toPicture = (row: PictureRow): WorkflowStepPicture => ({
  attachmentId: row.attachment_id,
  caption: row.caption,
  view: row.view,
  role: row.role,
  commit: row.commit_sha,
  takenAt: row.taken_at,
  width: Number(row.width),
  height: Number(row.height),
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  // The fork's own tables, outside upstream's numbered migrations as the workflow store's are.
  yield* sql`
    CREATE TABLE IF NOT EXISTS workflow_picture_slots (
      token TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      step TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      role TEXT NOT NULL,
      commit_sha TEXT,
      caption TEXT NOT NULL,
      view TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      -- A used or expired token's refusal is recorded once, however often it is sent again.
      refused_again INTEGER
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE TABLE IF NOT EXISTS workflow_pictures (
      attachment_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      step TEXT NOT NULL,
      role TEXT NOT NULL,
      commit_sha TEXT,
      caption TEXT NOT NULL,
      view TEXT NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      taken_at TEXT NOT NULL
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_pictures_run ON workflow_pictures (run_id, step)
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE TABLE IF NOT EXISTS workflow_picture_refusals (
      run_id TEXT NOT NULL,
      step TEXT NOT NULL,
      reason TEXT NOT NULL,
      bytes INTEGER,
      width INTEGER,
      height INTEGER,
      at TEXT NOT NULL
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_picture_refusals_run
    ON workflow_picture_refusals (run_id, step)
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE TABLE IF NOT EXISTS workflow_picture_views (
      run_id TEXT NOT NULL,
      step TEXT NOT NULL,
      PRIMARY KEY (run_id, step)
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE TABLE IF NOT EXISTS workflow_pictures_shown (
      run_id TEXT NOT NULL,
      step TEXT NOT NULL,
      of_step TEXT NOT NULL,
      PRIMARY KEY (run_id, step, of_step)
    )
  `.pipe(Effect.orDie);
  const changes = yield* PubSub.unbounded<string>();

  const now = Effect.map(DateTime.now, DateTime.formatIso);
  const counts = (runId: string, step: string) =>
    sql<{ readonly step: number; readonly run: number }>`
      SELECT
        (SELECT count(*) FROM workflow_pictures WHERE run_id = ${runId} AND step = ${step}) AS step,
        (SELECT count(*) FROM workflow_pictures WHERE run_id = ${runId}) AS run
    `.pipe(
      Effect.map(([row]) => ({ step: Number(row?.step ?? 0), run: Number(row?.run ?? 0) })),
      Effect.orDie,
    );
  /** Whether the slot's step ended after the slot was given, also when it has started again since. */
  const outlived = (slot: SlotRow) => {
    const given = DateTime.subtractDuration(DateTime.makeUnsafe(slot.expires_at), PICTURE_SLOT_TTL);
    return sql`
      SELECT 1 FROM workflow_steps
      WHERE run_id = ${slot.run_id} AND name = ${slot.step}
        AND (ended_at >= ${DateTime.formatIso(given)} OR started_at > ${DateTime.formatIso(given)})
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );
  };
  const pathOf = (attachmentId: string) =>
    resolveAttachmentRelativePath({ attachmentsDir, relativePath: `${attachmentId}.png` });

  const slots = Effect.fn("WorkflowPictures.slots")(function* (input: PictureSlotsInput) {
    // A step of another machine's run asks that machine, which keeps the run and its pictures.
    const run = yield* sql`SELECT 1 FROM workflow_runs WHERE run_id = ${input.runId}`.pipe(
      Effect.orElseSucceed(() => []),
    );
    if (run.length === 0) {
      return { ok: false, why: RUN_ELSEWHERE } satisfies PictureSlots;
    }
    const kept = yield* counts(input.runId, input.step);
    const asked = input.pictures.length;
    if (kept.step + asked > PICTURES_A_STEP) {
      return {
        ok: false,
        why: `This step keeps ${kept.step} pictures and may keep ${PICTURES_A_STEP}: ask for ${Math.max(0, PICTURES_A_STEP - kept.step)} at most.`,
      } satisfies PictureSlots;
    }
    if (kept.run + asked > PICTURES_A_RUN) {
      return {
        ok: false,
        why: `This run keeps ${kept.run} pictures and may keep ${PICTURES_A_RUN}: ask for ${Math.max(0, PICTURES_A_RUN - kept.run)} at most.`,
      } satisfies PictureSlots;
    }
    const expiresAt = DateTime.formatIso(
      DateTime.addDuration(yield* DateTime.now, PICTURE_SLOT_TTL),
    );
    // 256 random bits each, which no one can name before they are given.
    const rows = yield* Effect.forEach(
      input.pictures,
      (picture) =>
        sql<{ readonly token: string }>`
        INSERT INTO workflow_picture_slots
          (token, run_id, step, thread_id, role, commit_sha, caption, view, expires_at)
        VALUES (lower(hex(randomblob(32))), ${input.runId}, ${input.step}, ${input.threadId},
          ${input.role}, ${input.commit}, ${picture.caption}, ${picture.view}, ${expiresAt})
        RETURNING token
      `,
    ).pipe(sql.withTransaction, Effect.orDie);
    return { ok: true, tokens: rows.map(([row]) => row!.token), expiresAt } satisfies PictureSlots;
  });

  const refuse = Effect.fn("WorkflowPictures.refuse")(function* (
    slot: SlotRow,
    reason: PictureRefusal,
    measured: { readonly bytes?: number; readonly width?: number; readonly height?: number } = {},
    record = true,
  ) {
    if (record) {
      yield* sql`
        INSERT INTO workflow_picture_refusals (run_id, step, reason, bytes, width, height, at)
        VALUES (${slot.run_id}, ${slot.step}, ${reason}, ${measured.bytes ?? null},
          ${measured.width ?? null}, ${measured.height ?? null}, ${yield* now})
      `.pipe(Effect.orDie);
      yield* PubSub.publish(changes, slot.run_id);
    }
    const words = refusalWords(reason, [
      {
        step: slot.step,
        reason,
        bytes: measured.bytes ?? null,
        width: measured.width ?? null,
        height: measured.height ?? null,
      },
    ]);
    return {
      status: reason === "size" ? 413 : GONE.has(reason) ? 410 : 422,
      text: `Refused: ${words}.\n`,
    } satisfies PictureUploadResult;
  });

  const keepUpload = Effect.fn("WorkflowPictures.keepUpload")(function* (
    slot: SlotRow,
    bytes: Uint8Array,
  ) {
    const checked = yield* Effect.promise(() => checkPng(bytes));
    if (!checked.ok) {
      return yield* checked.reason === "dimensions"
        ? refuse(slot, "dimensions", { width: checked.width, height: checked.height })
        : refuse(slot, checked.reason);
    }
    const attachmentId = createAttachmentId(slot.thread_id);
    const path = attachmentId === null ? null : pathOf(attachmentId);
    if (attachmentId === null || path === null) {
      return { status: 500, text: "The picture couldn't be kept.\n" } satisfies PictureUploadResult;
    }
    yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
    yield* fileSystem.writeFile(path, checked.png, { flag: "wx" });
    const takenAt = yield* now;
    // Counted again with the row written, so pictures sent at once never pass a limit together.
    // An address ends with its step; one given in a turn the owner started after that has its time.
    const over = yield* Effect.gen(function* () {
      if (yield* outlived(slot)) return "step-ended" as const;
      const kept = yield* counts(slot.run_id, slot.step);
      if (kept.step >= PICTURES_A_STEP) return "step-limit" as const;
      if (kept.run >= PICTURES_A_RUN) return "run-limit" as const;
      yield* sql`
        INSERT INTO workflow_pictures
          (attachment_id, run_id, step, role, commit_sha, caption, view, width, height, taken_at)
        VALUES (${attachmentId}, ${slot.run_id}, ${slot.step}, ${slot.role}, ${slot.commit_sha},
          ${slot.caption}, ${slot.view}, ${checked.width}, ${checked.height}, ${takenAt})
      `;
      return null;
    }).pipe(
      sql.withTransaction,
      Effect.orDie,
      // A file with no row is one the sweep would never find.
      Effect.onError(() => fileSystem.remove(path, { force: true }).pipe(Effect.ignore)),
    );
    if (over !== null) {
      yield* fileSystem.remove(path, { force: true });
      return yield* refuse(slot, over);
    }
    yield* PubSub.publish(changes, slot.run_id);
    return {
      status: 201,
      text: `Kept "${slot.caption}" (${checked.width}×${checked.height}).\n`,
    } satisfies PictureUploadResult;
  });

  const upload = Effect.fn("WorkflowPictures.upload")(
    function* <E, R>(
      token: string,
      declaredBytes: number | undefined,
      read: Effect.Effect<Uint8Array | null, E, R>,
    ) {
      const at = yield* now;
      const [slot] = yield* sql<SlotRow>`
        SELECT run_id, step, thread_id, role, commit_sha, caption, view, expires_at, used_at
        FROM workflow_picture_slots WHERE token = ${token}
      `.pipe(Effect.orDie);
      if (slot === undefined) {
        return { status: 404, text: "No such upload address.\n" } satisfies PictureUploadResult;
      }
      // Sent again on a token it can't use: recorded the first time only.
      const first = sql`
        UPDATE workflow_picture_slots SET refused_again = 1
        WHERE token = ${token} AND refused_again IS NULL
        RETURNING token
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      );
      if (slot.expires_at <= at) return yield* refuse(slot, "expired", {}, yield* first);
      // Spent before the body is read, so two requests with one token can't both be read.
      const spent = yield* sql`
        UPDATE workflow_picture_slots SET used_at = ${at}
        WHERE token = ${token} AND used_at IS NULL
        RETURNING token
      `.pipe(Effect.orDie);
      if (spent.length === 0) return yield* refuse(slot, "used", {}, yield* first);
      if (declaredBytes !== undefined && declaredBytes > PICTURE_MAX_BYTES) {
        return yield* refuse(slot, "size", { bytes: declaredBytes });
      }
      const body = yield* read.pipe(
        Effect.map((bytes) => ({ bytes })),
        Effect.orElseSucceed(() => ({ bytes: null })),
        Effect.onInterrupt(() => refuse(slot, "unfinished")),
      );
      if (body.bytes === null) return yield* refuse(slot, "unfinished");
      if (body.bytes.length > PICTURE_MAX_BYTES) return yield* refuse(slot, "size");
      return yield* keepUpload(slot, body.bytes);
    },
    Effect.catchCause((cause) =>
      Effect.logError("A workflow picture couldn't be kept.", { cause }).pipe(
        Effect.as({ status: 500, text: "The picture couldn't be kept.\n" }),
      ),
    ),
  );

  const removeFiles = (attachmentIds: ReadonlyArray<string>) =>
    Effect.forEach(
      attachmentIds,
      (id) => {
        const path = pathOf(id);
        return path === null
          ? Effect.void
          : fileSystem.remove(path, { force: true }).pipe(Effect.ignore);
      },
      { discard: true },
    );

  const keep = Effect.fn("WorkflowPictures.keep")(function* (
    runId: string,
    step: string,
    given: PicturesKept,
  ) {
    const takenAt = yield* now;
    yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
    const files: Array<string> = [];
    const before = yield* Effect.gen(function* () {
      const rows: Array<
        { readonly id: string } & Pick<PictureRow, "caption" | "view" | "width" | "height">
      > = [];
      for (const { caption, view, png } of given.pictures.slice(0, PICTURES_A_STEP)) {
        if (png.length > PICTURE_MAX_BYTES) continue;
        const checked = yield* Effect.promise(() => checkPng(png));
        const attachmentId = createAttachmentId(runId);
        const path = attachmentId === null ? null : pathOf(attachmentId);
        if (!checked.ok || attachmentId === null || path === null) continue;
        files.push(attachmentId);
        yield* fileSystem.writeFile(path, checked.png, { flag: "wx" });
        rows.push({
          id: attachmentId,
          caption,
          view,
          width: checked.width,
          height: checked.height,
        });
      }
      return yield* Effect.gen(function* () {
        const replaced = yield* sql<{ readonly attachment_id: string }>`
          DELETE FROM workflow_pictures WHERE run_id = ${runId} AND role = ${given.from}
          RETURNING attachment_id
        `;
        for (const row of rows) {
          yield* sql`
            INSERT INTO workflow_pictures
              (attachment_id, run_id, step, role, commit_sha, caption, view, width, height, taken_at)
            VALUES (${row.id}, ${runId}, ${step}, ${given.from}, ${given.commit},
              ${row.caption}, ${row.view}, ${row.width}, ${row.height}, ${takenAt})
          `;
        }
        return replaced;
      }).pipe(sql.withTransaction);
      // A file with no row is one the sweep would never find.
    }).pipe(Effect.onError(() => removeFiles(files)));
    yield* removeFiles(before.map((row) => row.attachment_id));
    yield* PubSub.publish(changes, runId);
    return files.length;
  }, Effect.orDie);

  const ofRun = Effect.fn("WorkflowPictures.ofRun")(function* (runId: string) {
    const pictures = yield* sql<PictureRow>`
      SELECT attachment_id, step, role, commit_sha, caption, view, width, height, taken_at
      FROM workflow_pictures WHERE run_id = ${runId} ORDER BY taken_at, rowid
    `;
    const refusals = yield* sql<RefusalRow>`
      SELECT step, reason, bytes, width, height
      FROM workflow_picture_refusals WHERE run_id = ${runId} ORDER BY at, rowid
    `;
    const steps = new Map<string, { pictures: Array<WorkflowStepPicture>; refused?: string }>();
    const of = (step: string) => {
      const found = steps.get(step) ?? { pictures: [] };
      steps.set(step, found);
      return found;
    };
    for (const row of pictures) of(row.step).pictures.push(toPicture(row));
    for (const step of new Set(refusals.map((row) => row.step))) {
      const line = refusedLine(refusals.filter((row) => row.step === step));
      if (line !== undefined) of(step).refused = line;
    }
    return steps;
  }, Effect.orDie);

  const toView = Effect.fn("WorkflowPictures.toView")(function* (input: {
    readonly runId: string;
    readonly notStep: string;
    readonly step?: string | undefined;
    readonly skip: number;
    readonly limit: number;
  }) {
    const rows = yield* sql<PictureRow>`
      SELECT attachment_id, step, role, commit_sha, caption, view, width, height, taken_at
      FROM workflow_pictures
      WHERE run_id = ${input.runId} AND step != ${input.notStep}
        AND (${input.step ?? null} IS NULL OR step = ${input.step ?? null})
      ORDER BY taken_at DESC, rowid DESC
    `.pipe(Effect.orDie);
    const shown = yield* Effect.forEach(rows.slice(input.skip, input.skip + input.limit), (row) => {
      const path = resolveAttachmentPathById({ attachmentsDir, attachmentId: row.attachment_id });
      return path === null
        ? Effect.succeed([])
        : fileSystem.readFile(path).pipe(
            Effect.map((png) => [{ ...toPicture(row), step: row.step, png }]),
            Effect.orElseSucceed(() => []),
          );
    });
    return { total: rows.length, pictures: shown.flat() };
  });

  const viewed = Effect.fn("WorkflowPictures.viewed")(function* (
    runId: string,
    step: string,
    of: ReadonlyArray<string>,
  ) {
    // Together, as a view without whose pictures it was of counts as one of the agents'.
    yield* Effect.gen(function* () {
      yield* sql`
        INSERT OR IGNORE INTO workflow_picture_views (run_id, step) VALUES (${runId}, ${step})
      `;
      for (const from of of) {
        yield* sql`
          INSERT OR IGNORE INTO workflow_pictures_shown (run_id, step, of_step)
          VALUES (${runId}, ${step}, ${from})
        `;
      }
    }).pipe(sql.withTransaction);
  }, Effect.orDie);

  const seen = Effect.fn("WorkflowPictures.seen")(function* (runId: string) {
    const pictures = yield* sql<Pick<PictureRow, "step" | "role" | "commit_sha">>`
      SELECT step, role, commit_sha FROM workflow_pictures
      WHERE run_id = ${runId} ORDER BY taken_at, rowid
    `;
    const views = yield* sql<{ readonly step: string }>`
      SELECT step FROM workflow_picture_views WHERE run_id = ${runId} ORDER BY step
    `;
    const shown = yield* sql<{ readonly step: string; readonly of: string }>`
      SELECT step, of_step AS "of" FROM workflow_pictures_shown
      WHERE run_id = ${runId} ORDER BY step, of_step
    `;
    return {
      pictures: pictures.map((row) => ({ step: row.step, role: row.role, commit: row.commit_sha })),
      viewed: views.map((row) => row.step),
      shown: shown.map((row) => ({ step: row.step, of: row.of })),
    } satisfies PicturesSeen;
  }, Effect.orDie);

  const sweep = Effect.gen(function* () {
    const at = yield* DateTime.now;
    const before = DateTime.formatIso(DateTime.subtractDuration(at, PICTURES_KEPT));
    // A run that is gone, or ended long enough ago, keeps nothing.
    const gone = sql`
      SELECT run_id FROM (
        SELECT DISTINCT run_id FROM workflow_pictures
        UNION SELECT DISTINCT run_id FROM workflow_picture_refusals
        UNION SELECT DISTINCT run_id FROM workflow_picture_views
      ) AS kept
      WHERE NOT EXISTS (SELECT 1 FROM workflow_runs r WHERE r.run_id = kept.run_id)
        OR EXISTS (
          SELECT 1 FROM workflow_runs r
          WHERE r.run_id = kept.run_id AND r.ended_at IS NOT NULL AND r.ended_at < ${before}
        )
    `;
    const runs = (yield* gone.pipe(Effect.orDie)) as ReadonlyArray<{ readonly run_id: string }>;
    for (const { run_id } of runs) {
      const files = yield* sql<{ readonly attachment_id: string }>`
        SELECT attachment_id FROM workflow_pictures WHERE run_id = ${run_id}
      `.pipe(Effect.orDie);
      yield* removeFiles(files.map((file) => file.attachment_id));
      yield* sql`DELETE FROM workflow_pictures WHERE run_id = ${run_id}`.pipe(Effect.orDie);
      yield* sql`DELETE FROM workflow_picture_refusals WHERE run_id = ${run_id}`.pipe(Effect.orDie);
      yield* sql`DELETE FROM workflow_picture_views WHERE run_id = ${run_id}`.pipe(Effect.orDie);
      yield* sql`DELETE FROM workflow_pictures_shown WHERE run_id = ${run_id}`.pipe(Effect.orDie);
    }
    // Kept a day past their expiry, so a late upload is still told it came too late.
    yield* sql`
      DELETE FROM workflow_picture_slots
      WHERE expires_at < ${DateTime.formatIso(DateTime.subtractDuration(at, Duration.days(1)))}
    `.pipe(Effect.orDie);
  }).pipe(
    // Before workflows were ever turned on, there are no runs to read.
    Effect.catchCause((cause) => Effect.logWarning("Workflow pictures weren't swept.", { cause })),
  );

  return WorkflowPictures.of({
    slots,
    upload,
    keep,
    ofRun,
    toView,
    viewed,
    seen,
    changes,
    sweep,
  });
});

export const layer = Layer.effect(
  WorkflowPictures,
  Effect.gen(function* () {
    const pictures = yield* make;
    yield* pictures.sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_EVERY)), Effect.forkScoped);
    return pictures;
  }),
);
