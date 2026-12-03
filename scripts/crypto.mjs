// 合言葉（パスワード）による暗号化・復号。ブラウザ側(index.html)と同じ形式。
// 形式: {"v":1,"salt":base64,"iv":base64,"ct":base64}  AES-GCM 256 / PBKDF2-SHA256 210000回
const subtle = globalThis.crypto.subtle;
const ITER = 210000;

const b64 = (buf) => Buffer.from(buf).toString("base64");
const unb64 = (s) => new Uint8Array(Buffer.from(s, "base64"));

async function deriveKey(pass, salt) {
  const base = await subtle.importKey("raw", new TextEncoder().encode(String(pass).normalize("NFKC").trim()), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: ITER, hash: "SHA-256" },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function encryptJSON(obj, pass) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(pass, salt);
  const ct = await subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(obj)));
  return JSON.stringify({ v: 1, salt: b64(salt), iv: b64(iv), ct: b64(ct) });
}

export async function decryptJSON(text, pass) {
  const o = JSON.parse(text);
  const key = await deriveKey(pass, unb64(o.salt));
  const pt = await subtle.decrypt({ name: "AES-GCM", iv: unb64(o.iv) }, key, unb64(o.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
