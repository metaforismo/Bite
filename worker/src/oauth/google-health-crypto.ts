/** Purpose-separated encryption for Google Health OAuth credentials. */

const KEY_BYTES = 32;
const IV_BYTES = 12;
const KEY_VERSION = 1;

export type GoogleSecretPurpose = "code_verifier" | "access_token" | "refresh_token";

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function fromHex(value: string): Uint8Array {
  const clean = value.startsWith("0x") ? value.slice(2) : value;
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length !== KEY_BYTES * 2) {
    throw new Error("GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY must be 64 hex characters");
  }
  return Uint8Array.from({ length: KEY_BYTES }, (_, index) =>
    Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16)
  );
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function fromBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error("invalid encrypted secret encoding");
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function deriveKey(
  masterKeyHex: string,
  uid: string,
  purpose: GoogleSecretPurpose,
  context: string
): Promise<CryptoKey> {
  const master = await crypto.subtle.importKey("raw", fromHex(masterKeyHex), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({
    name: "HKDF",
    hash: "SHA-256",
    salt: utf8("bite/google-health-oauth/v1"),
    info: utf8(`uid:${uid}\npurpose:${purpose}\ncontext:${context}\nkey-version:${KEY_VERSION}`),
  }, master, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

function additionalData(uid: string, purpose: GoogleSecretPurpose, context: string): Uint8Array {
  return utf8(`bite-google-health|uid=${uid}|purpose=${purpose}|context=${context}|key-version=${KEY_VERSION}`);
}

export async function encryptGoogleSecret(
  plaintext: string,
  uid: string,
  purpose: GoogleSecretPurpose,
  context: string,
  masterKeyHex: string
): Promise<string> {
  if (plaintext.length === 0) throw new Error("cannot encrypt an empty OAuth secret");
  if (context.length === 0) throw new Error("OAuth secret context is required");
  const key = await deriveKey(masterKeyHex, uid, purpose, context);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const encrypted = await crypto.subtle.encrypt({
    name: "AES-GCM",
    iv,
    additionalData: additionalData(uid, purpose, context),
  }, key, utf8(plaintext));
  return `v${KEY_VERSION}.${base64Url(iv)}.${base64Url(new Uint8Array(encrypted))}`;
}

export async function decryptGoogleSecret(
  encoded: string,
  uid: string,
  purpose: GoogleSecretPurpose,
  context: string,
  masterKeyHex: string
): Promise<string> {
  const parts = encoded.split(".");
  if (parts.length !== 3 || parts[0] !== `v${KEY_VERSION}`) throw new Error("unsupported encrypted secret version");
  const iv = fromBase64Url(parts[1]);
  if (iv.length !== IV_BYTES) throw new Error("invalid encrypted secret IV");
  const key = await deriveKey(masterKeyHex, uid, purpose, context);
  const plaintext = await crypto.subtle.decrypt({
    name: "AES-GCM",
    iv,
    additionalData: additionalData(uid, purpose, context),
  }, key, fromBase64Url(parts[2]));
  return new TextDecoder().decode(plaintext);
}

export function randomOAuthValue(byteCount = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteCount)));
}

export async function sha256Base64Url(value: string): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(value))));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
