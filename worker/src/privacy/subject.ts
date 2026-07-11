const encoder = new TextEncoder();

async function hmacHex(value: string, secret: string): Promise<string> {
  if (secret.length < 32) throw new Error("privacy_hmac_key_invalid");
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function subjectDigest(uid: string, secret: string): Promise<string> {
  return hmacHex(`bite/privacy-subject/v1:${uid}`, secret);
}

export function idempotencyKeyHash(key: string, secret: string): Promise<string> {
  return hmacHex(`bite/privacy-idempotency/v1:${key}`, secret);
}
