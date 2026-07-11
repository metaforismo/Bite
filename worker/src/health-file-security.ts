import { decryptForUser } from "./encryption";

export const SUPPORTED_HEALTH_DOCUMENT_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/heic",
  "image/heif",
] as const;

export const FILE_ENCRYPTION_VERSION = "aes-256-gcm-hkdf-v1";
export const DEFAULT_FILE_ENCRYPTION_KEY_ID = "v1";

export function fileEncryptionContext(fileId: string, mimeType: string): string {
  return `bite/file/v1;id:${fileId};mime:${mimeType}`;
}

export interface EncryptedHealthFileMetadata {
  encryption: string;
  keyId: string;
  originalMimeType: string;
  plaintextBytes: string;
  plaintextSha256: string;
}

export async function decryptHealthFileObject(args: {
  object: R2ObjectBody;
  uid: string;
  fileId: string;
  mimeType: string;
  currentKey: string;
  currentKeyId?: string;
  previousKey?: string;
  previousKeyId?: string;
}): Promise<Uint8Array> {
  const metadata = args.object.customMetadata;
  if (metadata?.encryption !== FILE_ENCRYPTION_VERSION) {
    throw new Error("unencrypted_file_rejected");
  }
  if (metadata.originalMimeType !== args.mimeType) {
    throw new Error("file_metadata_mismatch");
  }

  const currentKeyId = args.currentKeyId ?? DEFAULT_FILE_ENCRYPTION_KEY_ID;
  if (!currentKeyId.trim()) {
    throw new Error("invalid_file_encryption_key_configuration");
  }
  if ((args.previousKey && !args.previousKeyId) || (!args.previousKey && args.previousKeyId)) {
    throw new Error("invalid_file_encryption_key_configuration");
  }
  if (args.previousKeyId && (!args.previousKeyId.trim() || args.previousKeyId === currentKeyId)) {
    throw new Error("invalid_file_encryption_key_configuration");
  }
  let key: string;
  if (metadata.keyId === currentKeyId) {
    key = args.currentKey;
  } else if (
    args.previousKey &&
    args.previousKeyId &&
    metadata.keyId === args.previousKeyId
  ) {
    key = args.previousKey;
  } else {
    throw new Error("unsupported_file_encryption_key");
  }

  const ciphertext = new Uint8Array(await args.object.arrayBuffer());
  const plaintext = await decryptForUser(
    ciphertext,
    args.uid,
    key,
    fileEncryptionContext(args.fileId, args.mimeType)
  );
  if (String(plaintext.byteLength) !== metadata.plaintextBytes) {
    throw new Error("file_size_integrity_failed");
  }
  const digest = await sha256Hex(plaintext);
  if (digest !== metadata.plaintextSha256) {
    throw new Error("file_digest_integrity_failed");
  }
  return plaintext;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function hasExpectedFileSignature(bytes: Uint8Array, mimeType: string): boolean {
  if (mimeType === "application/pdf") {
    return startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
  }
  if (mimeType === "image/jpeg") {
    return startsWith(bytes, [0xff, 0xd8, 0xff]);
  }
  if (mimeType === "image/png") {
    return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }
  if (mimeType === "image/heic" || mimeType === "image/heif") {
    if (bytes.length < 12) return false;
    const box = new TextDecoder("ascii").decode(bytes.slice(4, 12));
    return box.startsWith("ftyp") && /heic|heix|hevc|hevx|mif1|msf1/.test(box.slice(4));
  }
  return false;
}

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  return signature.every((value, index) => bytes[index] === value);
}
