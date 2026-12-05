import { describe, expect, it } from "vite-plus/test";

import { RELEASE_SIGNING_PUBLIC_KEY, verifyReleaseSignature } from "./releaseSignature.ts";
import {
  makeTestReleaseSigner,
  OTHER_RELEASE_PUBLIC_KEY,
  TEST_RELEASE_CHECKSUMS,
  TEST_RELEASE_CHECKSUMS_OTHER_NAMESPACE_SIGNATURE,
  TEST_RELEASE_CHECKSUMS_SIGNATURE,
  TEST_RELEASE_PUBLIC_KEY,
} from "./testing/releaseSignature.ts";

const message = new TextEncoder().encode(TEST_RELEASE_CHECKSUMS);
const verify = (bytes: Uint8Array, signature: string, key = TEST_RELEASE_PUBLIC_KEY) =>
  verifyReleaseSignature(bytes, signature, key);

describe("verifyReleaseSignature", () => {
  it("accepts ssh-keygen's signature in the release namespace", () => {
    expect(verify(message, TEST_RELEASE_CHECKSUMS_SIGNATURE)).toBe(true);
  });

  it("refuses changed checksums", () => {
    const changed = new TextEncoder().encode(TEST_RELEASE_CHECKSUMS.replace("0000", "1111"));
    expect(verify(changed, TEST_RELEASE_CHECKSUMS_SIGNATURE)).toBe(false);
  });

  it("refuses another key, another namespace and malformed signatures", () => {
    expect(verify(message, TEST_RELEASE_CHECKSUMS_SIGNATURE, OTHER_RELEASE_PUBLIC_KEY)).toBe(false);
    expect(verify(message, TEST_RELEASE_CHECKSUMS_OTHER_NAMESPACE_SIGNATURE)).toBe(false);
    expect(verify(message, "")).toBe(false);
    const badMagic = TEST_RELEASE_CHECKSUMS_SIGNATURE.replace("U1NIU0lH", "U1NIU0lI");
    expect(verify(message, badMagic)).toBe(false);
    expect(verify(message, TEST_RELEASE_CHECKSUMS_SIGNATURE, "ssh-rsa AAAA")).toBe(false);
  });

  it("checks against the owner's release key by default, and refuses everything with no key", () => {
    expect(RELEASE_SIGNING_PUBLIC_KEY).toMatch(
      /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/,
    );
    expect(verifyReleaseSignature(message, TEST_RELEASE_CHECKSUMS_SIGNATURE)).toBe(false);
    expect(verify(message, TEST_RELEASE_CHECKSUMS_SIGNATURE, "")).toBe(false);
  });
});

describe("makeTestReleaseSigner", () => {
  it("signs what verifyReleaseSignature accepts, and nothing else", () => {
    const signer = makeTestReleaseSigner();
    const signature = signer.sign(TEST_RELEASE_CHECKSUMS);
    expect(verify(message, signature, signer.publicKey)).toBe(true);
    expect(verify(message, signature, TEST_RELEASE_PUBLIC_KEY)).toBe(false);
  });
});
