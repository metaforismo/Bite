import type { Env } from "../types";

const encoder = new TextEncoder();
const KEYSET_TTL_MS = 60 * 60_000;
const KEYSET_URL = "https://www.gstatic.com/googlehealthapi/webhooks/webhooks_public_keyset.json";
const MAX_KEYSET_BYTES = 256 * 1024;
let keysetCache: { expiresAt: number; keys: Map<number, JsonWebKey> } | null = null;
let keysetFetch: typeof fetch = fetch;

export function __setGoogleHealthWebhookKeysetFetchForTests(value: typeof fetch | null): void {
  keysetFetch = value ?? fetch;
  keysetCache = null;
}

export async function secureAuthorizationMatches(actual: string | null, expected: string): Promise<boolean> {
  if (!actual || !expected) return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(actual)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const left = new Uint8Array(a); const right = new Uint8Array(b);
  let mismatch = left.length ^ right.length;
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    mismatch |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return mismatch === 0;
}

export async function secureAuthorizationMatchesEither(
  actual: string | null, current: string, previous?: string
): Promise<boolean> {
  // Always perform both comparisons. A fixed impossible sentinel keeps the
  // no-previous path structurally identical without accepting an empty value.
  const [matchesCurrent, matchesPrevious] = await Promise.all([
    secureAuthorizationMatches(actual, current),
    secureAuthorizationMatches(actual, previous ?? "\u0000no-previous-google-health-secret"),
  ]);
  return matchesCurrent || matchesPrevious;
}

/** Verifies Google's 5-byte Tink-prefixed, DER ECDSA-P256/SHA-256 signature. */
export async function verifyGoogleHealthWebhookSignature(
  env: Env, rawBody: Uint8Array, encodedSignature: string | null
): Promise<boolean> {
  if (!encodedSignature || !/^[A-Za-z0-9+/]+={0,2}$/.test(encodedSignature)) return false;
  let signed: Uint8Array;
  try { signed = Uint8Array.from(atob(encodedSignature), (character) => character.charCodeAt(0)); }
  catch { return false; }
  if (signed.length < 14 || signed[0] !== 1) return false;
  const keyId = new DataView(signed.buffer, signed.byteOffset + 1, 4).getUint32(0, false);
  let jwk = (await loadKeyset()).get(keyId);
  // A newly rotated key can arrive before the one-hour cache expires. Refresh
  // once on an unknown key id, never on an invalid signature for a known key.
  if (!jwk) jwk = (await loadKeyset(true)).get(keyId);
  if (!jwk) return false;
  let signature: Uint8Array;
  try { signature = derEcdsaToP1363(signed.subarray(5), 32); }
  catch { return false; }
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, rawBody);
  } catch { return false; }
}

async function loadKeyset(force = false): Promise<Map<number, JsonWebKey>> {
  const now = Date.now();
  if (!force && keysetCache && keysetCache.expiresAt > now) return keysetCache.keys;
  const response = await keysetFetch(KEYSET_URL, {
    headers: { Accept: "application/json" }, cf: { cacheTtl: 3600, cacheEverything: true },
  });
  if (!response.ok) throw new Error("google_health_webhook_keyset_unavailable");
  const advertised = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(advertised) && advertised > MAX_KEYSET_BYTES) throw new Error("google_health_webhook_keyset_invalid");
  const text = await response.text();
  if (new TextEncoder().encode(text).length > MAX_KEYSET_BYTES) throw new Error("google_health_webhook_keyset_invalid");
  let decoded: unknown;
  try { decoded = JSON.parse(text); } catch { throw new Error("google_health_webhook_keyset_invalid"); }
  const keys = parseTinkKeyset(decoded);
  if (!keys.size) throw new Error("google_health_webhook_keyset_invalid");
  keysetCache = { expiresAt: now + KEYSET_TTL_MS, keys };
  return keys;
}

function parseTinkKeyset(value: unknown): Map<number, JsonWebKey> {
  const result = new Map<number, JsonWebKey>();
  if (!value || typeof value !== "object" || !Array.isArray((value as { key?: unknown }).key)) return result;
  const items = (value as { key: unknown[] }).key;
  if (items.length > 20) return result;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as { keyId?: unknown; status?: unknown; outputPrefixType?: unknown; keyData?: { typeUrl?: unknown; value?: unknown; keyMaterialType?: unknown } };
    if (!Number.isInteger(row.keyId) || row.status !== "ENABLED" || typeof row.keyData?.value !== "string"
      || row.outputPrefixType !== "TINK" || row.keyData.keyMaterialType !== "ASYMMETRIC_PUBLIC"
      || row.keyData.typeUrl !== "type.googleapis.com/google.crypto.tink.EcdsaPublicKey") continue;
    try {
      const bytes = Uint8Array.from(atob(row.keyData.value), (character) => character.charCodeAt(0));
      const point = parseEcdsaPublicKeyProto(bytes);
      const x = normalizeP256Coordinate(point.x); const y = normalizeP256Coordinate(point.y);
      result.set(row.keyId as number, { kty: "EC", crv: "P-256", x: base64url(x), y: base64url(y), ext: true });
    } catch { /* Reject only the malformed key; another enabled rotation key may remain valid. */ }
  }
  return result;
}

function normalizeP256Coordinate(value: Uint8Array): Uint8Array {
  if (value.length === 32) return value;
  // Tink's BigInteger protobuf representation may include the unsigned sign
  // byte. Accept only that canonical P-256 widening.
  if (value.length === 33 && value[0] === 0) return value.slice(1);
  throw new Error("invalid_p256_coordinate");
}

function parseEcdsaPublicKeyProto(bytes: Uint8Array): { x: Uint8Array; y: Uint8Array } {
  let offset = 0; let x: Uint8Array | null = null; let y: Uint8Array | null = null;
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset); offset = tag.next;
    const field = tag.value >>> 3; const wire = tag.value & 7;
    if (wire === 0) { offset = readVarint(bytes, offset).next; continue; }
    if (wire !== 2) throw new Error("unsupported_wire_type");
    const size = readVarint(bytes, offset); offset = size.next;
    if (size.value < 0 || offset + size.value > bytes.length) throw new Error("truncated_proto");
    const data = bytes.slice(offset, offset + size.value); offset += size.value;
    if (field === 3) x = data;
    if (field === 4) y = data;
  }
  if (!x || !y) throw new Error("missing_public_point");
  return { x, y };
}

function readVarint(bytes: Uint8Array, start: number): { value: number; next: number } {
  let value = 0; let shift = 0; let next = start;
  while (next < bytes.length && shift <= 28) {
    const byte = bytes[next++]; value |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) return { value: value >>> 0, next };
    shift += 7;
  }
  throw new Error("invalid_varint");
}

function derEcdsaToP1363(der: Uint8Array, width: number): Uint8Array {
  let offset = 0;
  if (der[offset++] !== 0x30) throw new Error("invalid_der_sequence");
  const sequence = readDerLength(der, offset); offset = sequence.next;
  if (sequence.length !== der.length - offset) throw new Error("invalid_der_length");
  const integers: Uint8Array[] = [];
  for (let count = 0; count < 2; count++) {
    if (der[offset++] !== 0x02) throw new Error("invalid_der_integer");
    const size = readDerLength(der, offset); offset = size.next;
    let integer = der.slice(offset, offset + size.length); offset += size.length;
    if (!integer.length || (integer[0] & 0x80)) throw new Error("negative_der_integer");
    while (integer.length > 1 && integer[0] === 0) integer = integer.slice(1);
    if (integer.length > width) throw new Error("oversized_der_integer");
    integers.push(integer);
  }
  if (offset !== der.length) throw new Error("trailing_der_data");
  const output = new Uint8Array(width * 2);
  output.set(integers[0], width - integers[0].length);
  output.set(integers[1], width * 2 - integers[1].length);
  return output;
}

function readDerLength(bytes: Uint8Array, offset: number): { length: number; next: number } {
  const first = bytes[offset++];
  if (first === undefined) throw new Error("truncated_der");
  if (first < 0x80) return { length: first, next: offset };
  const count = first & 0x7f;
  if (!count || count > 2 || offset + count > bytes.length) throw new Error("invalid_der_length");
  let length = 0;
  for (let index = 0; index < count; index++) length = (length << 8) | bytes[offset++];
  if (length < 0x80) throw new Error("noncanonical_der_length");
  return { length, next: offset };
}

function base64url(value: Uint8Array): string {
  let binary = ""; for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
