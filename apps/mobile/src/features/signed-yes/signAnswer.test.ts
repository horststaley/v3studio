import { signedAnswerBytes, readSignedQuestion } from "@t3tools/client-runtime/signed-answer";
import { expect, it } from "vite-plus/test";

import { signAnswer } from "./signAnswer";

const shown = readSignedQuestion({
  runId: "run-1",
  name: "root",
  asking: "asking-1",
  request: {
    title: "Run this as root on garden-server?",
    choices: ["Run it", "No"],
    data: { body: "Exactly this:\n\n```text\n./restart.sh\n```" },
  },
  askedAt: "2026-12-29T10:00:00.000Z",
  thread: null,
  signed: { server: "garden-server" },
});
const refuse = (code: string) => () =>
  Promise.reject(Object.assign(new Error("Nothing was signed."), { code }));

it("sends a Yes with the time and the signature over all that was shown, asked for by its title", async () => {
  const asked: Array<readonly [Uint8Array, string]> = [];
  const sign = async (...call: readonly [Uint8Array, string]) => {
    asked.push(call);
    return new Uint8Array([0x30, 0x0a]);
  };
  const answer = await signAnswer(shown, "Run it", sign, () => Date.UTC(2026, 11, 29, 10, 0, 1));
  const signedAt = "2026-12-29T10:00:01Z";
  expect(answer).toEqual({ kind: "send", signed: { signature: "300a", signedAt } });
  if (shown === null) throw new Error("it can't be signed");
  expect(asked).toEqual([
    [signedAnswerBytes(shown, "Run it", signedAt), "Run this as root on garden-server?"],
  ]);
});

it("sends nothing when the phone doesn't confirm the person, or has no key any more", async () => {
  for (const [code, kind] of [
    ["ERR_YES_KEY_STOPPED", "stopped"],
    ["ERR_YES_KEY_GONE", "gone"],
    ["ERR_YES_KEY_NO_PASSCODE", "gone"],
    ["ERR_YES_KEY_UNSUPPORTED", "failed"],
    ["E_OTHER", "failed"],
  ] as const) {
    expect((await signAnswer(shown, "Run it", refuse(code))).kind, code).toBe(kind);
  }
});

it("never signs what it couldn't show, and takes a No without a signature", async () => {
  const never = () => Promise.reject(new Error("The key was asked."));
  expect((await signAnswer(null, "Run it", never)).kind).toBe("failed");
  expect(await signAnswer(null, "No", never)).toEqual({ kind: "send" });
  expect(await signAnswer(shown, "No", never)).toEqual({ kind: "send" });
});
