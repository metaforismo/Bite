import { describe, expect, it } from "vitest";
import {
  decryptGoogleSecret,
  encryptGoogleSecret,
  randomOAuthValue,
  sha256Base64Url,
  sha256Hex,
} from "../src/oauth/google-health-crypto";

const key = "12".repeat(32);
const otherKey = "34".repeat(32);

describe("Google Health OAuth secret encryption", () => {
  it("round-trips with purpose, user and record context bound as AAD", async () => {
    const encrypted = await encryptGoogleSecret("refresh-secret", "uid-1", "refresh_token", "connection", key);
    expect(encrypted).not.toContain("refresh-secret");
    await expect(decryptGoogleSecret(encrypted, "uid-1", "refresh_token", "connection", key))
      .resolves.toBe("refresh-secret");
    await expect(decryptGoogleSecret(encrypted, "uid-2", "refresh_token", "connection", key)).rejects.toThrow();
    await expect(decryptGoogleSecret(encrypted, "uid-1", "access_token", "connection", key)).rejects.toThrow();
    await expect(decryptGoogleSecret(encrypted, "uid-1", "refresh_token", "other", key)).rejects.toThrow();
    await expect(decryptGoogleSecret(encrypted, "uid-1", "refresh_token", "connection", otherKey)).rejects.toThrow();
  });

  it("cannot swap verifier ciphertext between authorization attempts", async () => {
    const encrypted = await encryptGoogleSecret("verifier", "uid-1", "code_verifier", "attempt-1", key);
    await expect(decryptGoogleSecret(encrypted, "uid-1", "code_verifier", "attempt-2", key)).rejects.toThrow();
  });

  it("rejects malformed keys and tampered ciphertext", async () => {
    await expect(encryptGoogleSecret("secret", "uid", "access_token", "connection", "00")).rejects.toThrow();
    const encrypted = await encryptGoogleSecret("secret", "uid", "access_token", "connection", key);
    const parts = encrypted.split(".");
    parts[2] = (parts[2].startsWith("A") ? "B" : "A") + parts[2].slice(1);
    const tampered = parts.join(".");
    await expect(decryptGoogleSecret(tampered, "uid", "access_token", "connection", key)).rejects.toThrow();
  });

  it("creates high-entropy URL-safe state and deterministic hashes", async () => {
    const first = randomOAuthValue(32);
    const second = randomOAuthValue(32);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(second).not.toBe(first);
    expect(await sha256Hex(first)).toMatch(/^[a-f0-9]{64}$/u);
    expect(await sha256Base64Url(first)).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  });
});
