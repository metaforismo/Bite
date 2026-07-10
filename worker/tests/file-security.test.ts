import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { __setTestVerifier } from "../src/middleware/auth";
import { decryptForUser, encryptForUser } from "../src/encryption";
import {
  FILE_ENCRYPTION_VERSION,
  decryptHealthFileObject,
  fileEncryptionContext,
  hasExpectedFileSignature,
} from "../src/health-file-security";

const TEST_UID = "file-security-user";
const TEST_KEY = "0000000000000000000000000000000000000000000000000000000000000000";

beforeAll(async () => {
  const testEnv = env as unknown as { DB: D1Database };
  await testEnv.DB.prepare(
    "CREATE TABLE IF NOT EXISTS request_log (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, firebase_uid text, path text NOT NULL, method text NOT NULL, status integer NOT NULL, latency_ms integer NOT NULL, created_at integer NOT NULL)"
  ).run();
  await testEnv.DB.prepare(
    "CREATE TABLE IF NOT EXISTS files (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, r2_key text NOT NULL, mime_type text NOT NULL, size_bytes integer NOT NULL, uploaded_at integer NOT NULL, upload_state text DEFAULT 'stored' NOT NULL, upload_started_at integer)"
  ).run();
});

beforeEach(async () => {
  __setTestVerifier(async () => ({ uid: TEST_UID, email: "files@example.com" }));
  const testEnv = env as unknown as { DB: D1Database; FILES: R2Bucket };
  await testEnv.DB.exec("DELETE FROM files;");
  const listed = await testEnv.FILES.list();
  if (listed.objects.length > 0) {
    await testEnv.FILES.delete(listed.objects.map((object) => object.key));
  }
});

afterEach(() => {
  __setTestVerifier(null);
});

describe("health document encryption", () => {
  it("round-trips only with the same user and file context", async () => {
    const plaintext = new TextEncoder().encode("private lab result");
    const context = fileEncryptionContext("file-a", "application/pdf");
    const ciphertext = await encryptForUser(plaintext, TEST_UID, TEST_KEY, context);

    expect(ciphertext).not.toEqual(plaintext);
    await expect(
      decryptForUser(ciphertext, TEST_UID, TEST_KEY, fileEncryptionContext("file-b", "application/pdf"))
    ).rejects.toThrow();
    await expect(decryptForUser(ciphertext, "another-user", TEST_KEY, context)).rejects.toThrow();

    const decrypted = await decryptForUser(ciphertext, TEST_UID, TEST_KEY, context);
    expect(new TextDecoder().decode(decrypted)).toBe("private lab result");
  });

  it("rejects tampered ciphertext", async () => {
    const context = fileEncryptionContext("file-a", "application/pdf");
    const ciphertext = await encryptForUser("private lab result", TEST_UID, TEST_KEY, context);
    ciphertext[ciphertext.length - 1] ^= 0xff;
    await expect(decryptForUser(ciphertext, TEST_UID, TEST_KEY, context)).rejects.toThrow();
  });
});

describe("health document signatures", () => {
  it("accepts matching PDF, PNG, JPEG, and HEIC signatures", () => {
    expect(hasExpectedFileSignature(new TextEncoder().encode("%PDF-1.7"), "application/pdf")).toBe(true);
    expect(hasExpectedFileSignature(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg")).toBe(true);
    expect(hasExpectedFileSignature(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image/png")).toBe(true);
    expect(hasExpectedFileSignature(new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]), "image/heic")).toBe(true);
  });

  it("rejects extension or Content-Type spoofing", () => {
    expect(hasExpectedFileSignature(new TextEncoder().encode("not a pdf"), "application/pdf")).toBe(false);
    expect(hasExpectedFileSignature(new TextEncoder().encode("%PDF-1.7"), "image/jpeg")).toBe(false);
  });
});

describe("PUT /v1/files/:id/upload", () => {
  it("stores ciphertext with versioned metadata and never plaintext", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.7\nprivate lab result");
    const issued = await issueUpload("application/pdf", pdf.length);

    const response = await app.fetch(
      new Request(issued.uploadUrl, {
        method: "PUT",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/pdf",
          "Content-Length": String(pdf.byteLength),
        },
        body: pdf,
      }),
      env as unknown as Record<string, unknown>
    );
    expect(response.status).toBe(200);

    const overwrite = await upload(issued.uploadUrl, pdf, "application/pdf");
    expect(overwrite).toBe(409);

    const object = await (env as unknown as { FILES: R2Bucket }).FILES.get(
      `users/${TEST_UID}/uploads/${issued.fileId}`
    );
    expect(object).not.toBeNull();
    expect(object?.httpMetadata?.contentType).toBe("application/octet-stream");
    expect(object?.customMetadata?.encryption).toBe(FILE_ENCRYPTION_VERSION);
    const decryptedObject = await decryptHealthFileObject({
      object: object!,
      uid: TEST_UID,
      fileId: issued.fileId,
      mimeType: "application/pdf",
      currentKey: TEST_KEY,
    });
    expect(decryptedObject).toEqual(pdf);

    const objectAgain = await (env as unknown as { FILES: R2Bucket }).FILES.get(
      `users/${TEST_UID}/uploads/${issued.fileId}`
    );
    const stored = new Uint8Array(await objectAgain!.arrayBuffer());
    expect(new TextDecoder().decode(stored)).not.toContain("private lab result");

    const decrypted = await decryptForUser(
      stored,
      TEST_UID,
      TEST_KEY,
      fileEncryptionContext(issued.fileId, "application/pdf")
    );
    expect(decrypted).toEqual(pdf);
  });

  it("rejects wrong size, media type, and signature without writing R2", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.7\nprivate lab result");
    const wrongSize = await issueUpload("application/pdf", pdf.length + 1);
    expect(await upload(wrongSize.uploadUrl, pdf, "application/pdf")).toBe(400);

    const wrongType = await issueUpload("application/pdf", pdf.length);
    expect(await upload(wrongType.uploadUrl, pdf, "image/jpeg")).toBe(415);

    const spoofed = new TextEncoder().encode("not actually a pdf");
    const wrongSignature = await issueUpload("application/pdf", spoofed.length);
    expect(await upload(wrongSignature.uploadUrl, spoofed, "application/pdf")).toBe(415);

    const objects = await (env as unknown as { FILES: R2Bucket }).FILES.list();
    expect(objects.objects).toHaveLength(0);
  });

  it("allows exactly one writer when uploads race", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.7\nprivate lab result");
    const issued = await issueUpload("application/pdf", pdf.length);
    const statuses = await Promise.all([
      upload(issued.uploadUrl, pdf, "application/pdf"),
      upload(issued.uploadUrl, pdf, "application/pdf"),
    ]);
    expect(statuses.sort()).toEqual([200, 409]);
  });
});

async function issueUpload(mimeType: string, sizeBytes: number) {
  const response = await app.fetch(
    new Request("https://bite.test/v1/files/upload-url", {
      method: "POST",
      headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
      body: JSON.stringify({ mimeType, displayName: "labs.pdf", sizeBytes }),
    }),
    env as unknown as Record<string, unknown>
  );
  expect(response.status).toBe(200);
  return response.json<{ fileId: string; uploadUrl: string }>();
}

async function upload(url: string, bytes: Uint8Array, contentType: string): Promise<number> {
  const response = await app.fetch(
    new Request(url, {
      method: "PUT",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": contentType,
        "Content-Length": String(bytes.byteLength),
      },
      body: bytes,
    }),
    env as unknown as Record<string, unknown>
  );
  return response.status;
}
