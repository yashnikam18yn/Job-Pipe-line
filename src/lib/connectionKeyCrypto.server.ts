// AES-256-GCM encryption for per-user Gmail refresh tokens.
// Stored format: base64( iv[12] | tag[16] | ciphertext ). Key: APP_USER_CONNECTION_KEY_SECRET (32 bytes, base64).
// Uses WebCrypto so it runs on Cloudflare Workers, Vercel and Node alike.

const IV_LEN = 12;
const TAG_LEN = 16;

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function readConnectionKey(secret = process.env["APP_USER_CONNECTION_KEY_SECRET"]): Uint8Array {
  if (!secret) throw new Error("APP_USER_CONNECTION_KEY_SECRET is not set. Generate one with: openssl rand -base64 32");
  let raw: Uint8Array;
  try { raw = b64ToBytes(secret); } catch { throw new Error("APP_USER_CONNECTION_KEY_SECRET must be base64."); }
  if (raw.length !== 32) throw new Error(`APP_USER_CONNECTION_KEY_SECRET must decode to 32 bytes (got ${raw.length}).`);
  return raw;
}

async function importKey(raw: Uint8Array) {
  return crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptConnectionKey(plaintext: string, rawKey = readConnectionKey()): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, tagLength: TAG_LEN * 8 }, await importKey(rawKey), new TextEncoder().encode(plaintext)),
  );
  // WebCrypto returns ciphertext|tag; store iv|tag|ciphertext like the original Node implementation.
  const ct = sealed.subarray(0, sealed.length - TAG_LEN);
  const tag = sealed.subarray(sealed.length - TAG_LEN);
  const out = new Uint8Array(IV_LEN + TAG_LEN + ct.length);
  out.set(iv, 0);
  out.set(tag, IV_LEN);
  out.set(ct, IV_LEN + TAG_LEN);
  return bytesToB64(out);
}

export async function decryptConnectionKey(stored: string, rawKey = readConnectionKey()): Promise<string> {
  const buf = b64ToBytes(stored);
  if (buf.length < IV_LEN + TAG_LEN + 1) throw new Error("Stored Gmail connection is corrupt. Reconnect Gmail.");
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ct = buf.subarray(IV_LEN + TAG_LEN);
  const sealed = new Uint8Array(ct.length + TAG_LEN);
  sealed.set(ct, 0);
  sealed.set(tag, ct.length);
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource, tagLength: TAG_LEN * 8 }, await importKey(rawKey), sealed as BufferSource);
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error("Could not decrypt the Gmail connection (key changed?). Reconnect Gmail.");
  }
}
