// oxlint-disable effecttsgo/node-builtin-import -- Effect's Crypto has no Ed25519 keys or signing.
import * as NodeCrypto from "node:crypto";

import { RELEASE_SIGNATURE_NAMESPACE } from "../releaseSignature.ts";

/** A throwaway test key's release signature, made with `ssh-keygen -Y sign -n v3studio-release`. */
export const TEST_RELEASE_PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOI5jSNv+dh9MsxT5V7hJrUgArVOcnDDEQJqE1T88y/9";

/** A key that signed nothing here. */
export const OTHER_RELEASE_PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEfKvSmEfxpds3ER2Zn7od/Hm2VLkoNYQOx9mqMSo+NS";

export const TEST_RELEASE_CHECKSUMS =
  "0000000000000000000000000000000000000000000000000000000000000000  v3studio-1.2.3-linux-x64.tar.gz\n";

/** TEST_RELEASE_CHECKSUMS signed by TEST_RELEASE_PUBLIC_KEY in the release namespace. */
export const TEST_RELEASE_CHECKSUMS_SIGNATURE = `-----BEGIN SSH SIGNATURE-----
U1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAg4jmNI2/52H0yzFPlXuEmtSACtU
5ycMMRAmoTVPzzL/0AAAAQdjNzdHVkaW8tcmVsZWFzZQAAAAAAAAAGc2hhNTEyAAAAUwAA
AAtzc2gtZWQyNTUxOQAAAEAdlRbQo1oksPCySE2Si9/POsrDrIunuAEY062h6u5C+IcZ4M
UrhSpYtpdH1SaRMrvFjm4xNzqt/Hzd/kFaIfgE
-----END SSH SIGNATURE-----
`;

/** TEST_RELEASE_CHECKSUMS signed by TEST_RELEASE_PUBLIC_KEY in the `file` namespace. */
export const TEST_RELEASE_CHECKSUMS_OTHER_NAMESPACE_SIGNATURE = `-----BEGIN SSH SIGNATURE-----
U1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAg4jmNI2/52H0yzFPlXuEmtSACtU
5ycMMRAmoTVPzzL/0AAAAEZmlsZQAAAAAAAAAGc2hhNTEyAAAAUwAAAAtzc2gtZWQyNTUx
OQAAAEC8OyFoHWL8W6ROAJ9me7rS38T13aR9Lu+WZj7NRRYcfIvky36nJbGBIe25KXR937
09QupzJlfR6sPHBRdTJX8J
-----END SSH SIGNATURE-----
`;

function sshString(bytes: Uint8Array): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/**
 * A fresh Ed25519 key that signs as `ssh-keygen -Y sign -n v3studio-release` does, so tests can
 * sign the checksums they serve. `publicKey` is its `ssh-ed25519` line.
 */
export function makeTestReleaseSigner(): {
  readonly publicKey: string;
  readonly sign: (message: string | Uint8Array) => string;
} {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  const blob = Buffer.concat([sshString(Buffer.from("ssh-ed25519")), sshString(raw)]);
  const fields = (digest: Buffer) => [
    sshString(Buffer.from(RELEASE_SIGNATURE_NAMESPACE)),
    sshString(Buffer.alloc(0)),
    sshString(Buffer.from("sha512")),
    sshString(digest),
  ];
  return {
    publicKey: `ssh-ed25519 ${blob.toString("base64")}`,
    sign: (message) => {
      const digest = NodeCrypto.createHash("sha512").update(message).digest();
      const signature = NodeCrypto.sign(
        null,
        Buffer.concat([Buffer.from("SSHSIG"), ...fields(digest)]),
        privateKey,
      );
      const version = Buffer.alloc(4);
      version.writeUInt32BE(1);
      const body = Buffer.concat([
        Buffer.from("SSHSIG"),
        version,
        sshString(blob),
        ...fields(digest).slice(0, 3),
        sshString(Buffer.concat([sshString(Buffer.from("ssh-ed25519")), sshString(signature)])),
      ]).toString("base64");
      const lines = body.match(/.{1,70}/g) ?? [];
      return `-----BEGIN SSH SIGNATURE-----\n${lines.join("\n")}\n-----END SSH SIGNATURE-----\n`;
    },
  };
}
