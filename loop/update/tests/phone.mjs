// Stand-ins for the owner's phones. `phone.mjs NAME...` makes a key for each, in `/srv/loop/NAME.pem`,
// gives V3 Studio's stand-in all of them, and prints the code each one shows, a line each. The rules are in
// loop/warden/README.md, "Signed answers", and are written out here again, apart from the warden's code.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

const HERE = "/srv/loop";
const SIGNS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** What a phone's key signs over these texts, in the README's order. */
export const sign = (name, texts) => {
  const lines = texts.map((text) => `${Buffer.byteLength(text)}:${text}\n`);
  const key = NodeFS.readFileSync(`${HERE}/${name}.pem`, "utf8");
  return NodeCrypto.sign("sha256", `v3studio signed yes 1\n${lines.join("")}`, key).toString("hex");
};

const code = (point) => {
  const digest = NodeCrypto.createHash("sha256").update("v3studio phone key 1\n").update(point);
  const bits = [...digest.digest()].map((byte) => byte.toString(2).padStart(8, "0")).join("");
  return Array.from({ length: 20 }, (_, at) =>
    SIGNS.charAt(Number.parseInt(bits.slice(at * 5, at * 5 + 5), 2)),
  ).join("");
};

if (import.meta.main) {
  const keys = process.argv.slice(2).map((name) => {
    const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    NodeFS.writeFileSync(`${HERE}/${name}.pem`, pem, { mode: 0o600 });
    // The point is the end of the key's DER form.
    const point = publicKey.export({ type: "spki", format: "der" }).subarray(-65);
    console.log(code(point));
    return { publicKey: point.toString("hex"), name };
  });
  NodeFS.writeFileSync(`${HERE}/phone-keys.json`, JSON.stringify({ keys }));
}
