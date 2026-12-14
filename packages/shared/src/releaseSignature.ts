// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no Ed25519 verify.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";

/**
 * The owner's `ssh-ed25519` release key, which must have signed each release's SHA256SUMS
 * (SHA256SUMS.sig); fingerprint SHA256:YGPn3Kiv47BMYkliYKMUlglWhIZnZm+AX3TIGkLlChM.
 * install.sh and install.ps1 keep copies; install.test.ts checks they match.
 */
export const RELEASE_SIGNING_PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKRK3Xtz4lA2le06CtlOhJ+BT4KXqAI5yNwIaJoK936l";

/** The key the server checks releases with: RELEASE_SIGNING_PUBLIC_KEY, or a test's own. */
export const ReleaseSigningKey = Context.Reference<string>(
  "@t3tools/shared/releaseSignature/ReleaseSigningKey",
  { defaultValue: () => RELEASE_SIGNING_PUBLIC_KEY },
);

/** The SSH signature namespace, so a signature made for anything else never verifies here. */
export const RELEASE_SIGNATURE_NAMESPACE = "v3studio-release";
export const RELEASE_SIGNATURE_FILE = "SHA256SUMS.sig";

const MAGIC = new TextEncoder().encode("SSHSIG");
const ARMOR =
  /^-----BEGIN SSH SIGNATURE-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n?-----END SSH SIGNATURE-----\s*$/;

class Reader {
  private offset = 0;
  private readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  take(length: number): Uint8Array {
    if (this.offset + length > this.bytes.length) throw new Error("truncated");
    const out = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }

  uint32(): number {
    const b = this.take(4);
    return ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0;
  }

  string(): Uint8Array {
    return this.take(this.uint32());
  }

  get done(): boolean {
    return this.offset === this.bytes.length;
  }
}

function sshString(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
}

function concat(...parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const equal = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

/** The 32-byte Ed25519 key in an `ssh-ed25519 AAAA… comment` line, or undefined. */
function ed25519PublicKey(
  line: string,
): { readonly blob: Uint8Array; readonly key: Uint8Array } | undefined {
  const [type, base64] = line.trim().split(/\s+/);
  if (type !== "ssh-ed25519" || base64 === undefined) return undefined;
  const blob = new Uint8Array(Buffer.from(base64, "base64"));
  const reader = new Reader(blob);
  if (text(reader.string()) !== "ssh-ed25519") return undefined;
  const key = reader.string();
  return key.length === 32 && reader.done ? { blob, key } : undefined;
}

/**
 * Whether `signature` (the armored text of SHA256SUMS.sig, as `ssh-keygen -Y sign` writes it) is
 * a valid signature of `message` by `publicKey` in the release namespace. Never throws.
 */
export function verifyReleaseSignature(
  message: Uint8Array,
  signature: string,
  publicKey: string = RELEASE_SIGNING_PUBLIC_KEY,
): boolean {
  try {
    const signer = ed25519PublicKey(publicKey);
    const armored = ARMOR.exec(signature.trim());
    if (signer === undefined || armored?.[1] === undefined) return false;
    const reader = new Reader(
      new Uint8Array(Buffer.from(armored[1].replace(/\s+/g, ""), "base64")),
    );
    if (!equal(reader.take(6), MAGIC) || reader.uint32() !== 1) return false;
    const signedBy = reader.string();
    const namespace = reader.string();
    const reserved = reader.string();
    const hashAlgorithm = text(reader.string());
    const signatureBlob = new Reader(reader.string());
    if (!reader.done || !equal(signedBy, signer.blob)) return false;
    if (text(namespace) !== RELEASE_SIGNATURE_NAMESPACE) return false;
    if (hashAlgorithm !== "sha512" && hashAlgorithm !== "sha256") return false;
    if (text(signatureBlob.string()) !== "ssh-ed25519") return false;
    const raw = signatureBlob.string();
    if (raw.length !== 64 || !signatureBlob.done) return false;
    const digest = NodeCrypto.createHash(hashAlgorithm).update(message).digest();
    const signed = concat(
      MAGIC,
      sshString(namespace),
      sshString(reserved),
      sshString(new TextEncoder().encode(hashAlgorithm)),
      sshString(new Uint8Array(digest)),
    );
    const key = NodeCrypto.createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(signer.key).toString("base64url") },
      format: "jwk",
    });
    return NodeCrypto.verify(null, signed, key, raw);
  } catch {
    return false;
  }
}
