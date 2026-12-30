// oxlint-disable effecttsgo/node-builtin-import -- The warden's examples are a file, and Node checks their signatures as the warden does.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import {
  phoneKeyCode,
  phoneKeyCodeBytes,
  readSignedQuestion,
  signedAnswerBytes,
  signedAtText,
} from "./signedAnswer.ts";

interface Example {
  readonly name: string;
  readonly server: string;
  readonly run: string;
  readonly question: string;
  readonly asking: string;
  readonly choice: string;
  readonly signedAt: string;
  readonly request: {
    readonly title: string;
    readonly choices: ReadonlyArray<string>;
    readonly choiceDetails: ReadonlyArray<{ readonly value: string }>;
    readonly data: { readonly body: string };
  };
  readonly bytes: ReadonlyArray<string>;
  readonly signature: string;
}
const shared: {
  readonly phone: { readonly key: string; readonly code: string };
  readonly other_phone: { readonly key: string; readonly code: string };
  readonly examples: ReadonlyArray<Example>;
  readonly "bodies the phone won't sign": ReadonlyArray<string>;
} = JSON.parse(
  NodeFS.readFileSync(
    new URL("../../../loop/warden/tests/signed-yes.json", import.meta.url),
    "utf8",
  ),
);

const questionOf = (example: Example): WorkflowQuestion => ({
  runId: example.run,
  name: example.question,
  asking: example.asking,
  request: example.request as unknown as WorkflowQuestion["request"],
  askedAt: "2026-12-29T10:00:00.000Z",
  thread: null,
  signed: { server: example.server },
});
const [root] = shared.examples as readonly [Example];
const withRequest = (change: object) =>
  readSignedQuestion(questionOf({ ...root, request: { ...root.request, ...change } }));

describe("a signed answer", () => {
  it("is over the bytes that the warden checks", () => {
    const point = Buffer.from(shared.phone.key, "hex");
    const key = NodeCrypto.createPublicKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        x: point.subarray(1, 33).toString("base64url"),
        y: point.subarray(33).toString("base64url"),
      },
    });
    for (const example of shared.examples) {
      const shown = readSignedQuestion(questionOf(example));
      if (shown === null) throw new Error(`${example.name} can't be signed`);
      const bytes = signedAnswerBytes(shown, example.choice, example.signedAt);
      expect(new TextDecoder().decode(bytes)).toBe(example.bytes.join("\n"));
      const signature = Buffer.from(example.signature, "hex");
      expect(NodeCrypto.verify("sha256", bytes, key, signature)).toBe(true);
      const other = signedAnswerBytes(shown, "No", example.signedAt);
      expect(NodeCrypto.verify("sha256", other, key, signature)).toBe(false);
    }
  });

  it("counts a text's length in bytes, not in letters", () => {
    const shown = readSignedQuestion({ ...questionOf(root), runId: "é" });
    if (shown === null) throw new Error("it can't be signed");
    expect(new TextDecoder().decode(signedAnswerBytes(shown, "No", ""))).toContain("\n2:é\n");
  });

  it("holds the time in whole seconds, in UTC", () => {
    expect(signedAtText(Date.UTC(2026, 11, 29, 9, 5, 7, 999))).toBe("2026-12-29T09:05:07Z");
  });

  it("draws all of the body, and nothing beside it", () => {
    expect(withRequest({})?.blocks).toEqual([
      {
        kind: "words",
        text: "What it does, in the agent's words: Restarts the example service.",
      },
      { kind: "words", text: "On garden-server, once, exactly this:" },
      { kind: "code", text: "./restart.sh 'a b' --at=7:30" },
      { kind: "words", text: "The script restart.sh, whole:" },
      {
        kind: "code",
        text: '#!/bin/bash\n\nsystemctl restart "$1"  # 2:lines\n\techo *done*',
      },
      { kind: "words", text: "This has all of the server's rights." },
    ]);
  });

  it("can't be given to a text that could show as something else", () => {
    for (const body of shared["bodies the phone won't sign"]) {
      expect(withRequest({ data: { body } }), JSON.stringify(body)).toBeNull();
    }
    for (const change of [
      { title: undefined },
      { title: "" },
      { title: "Run it?\nNo, don't" },
      { title: "Run\u202eit?" },
      { data: {} },
      { choices: [] },
      { choices: ["Run it", 1] },
      { choices: "Run it" },
      { choices: ["Run\u200bit", "No"] },
      { choiceDetails: [{ value: "No", description: "Nothing\nruns." }] },
    ]) {
      expect(withRequest(change), JSON.stringify(change)).toBeNull();
    }
    const { signed: _signed, ...unmarked } = questionOf(root);
    expect(readSignedQuestion(unmarked)).toBeNull();
    const { asking: _asking, ...unnamed } = questionOf(root);
    expect(readSignedQuestion(unnamed)).toBeNull();
  });
});

it("a phone key's code is the one that the warden works out", () => {
  for (const { key, code } of [shared.phone, shared.other_phone]) {
    const digest = NodeCrypto.createHash("sha256")
      .update(phoneKeyCodeBytes(Buffer.from(key, "hex")))
      .digest();
    expect(phoneKeyCode(digest)).toBe(code);
  }
});
