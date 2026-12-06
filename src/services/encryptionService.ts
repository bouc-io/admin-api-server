import crypto from "crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12; // 96-bit IV for GCM
const TAG_LENGTH = 16; // 128-bit auth tag

/**
 * Get the encryption key from env.
 *
 * Required: a missing or malformed key used to degrade to storing provider API
 * keys as "UNENCRYPTED:<plaintext>", which silently put live credentials in the
 * database in the clear. Callers that write secrets now fail instead.
 */
function getKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex) {
    throw new Error(
      "ENCRYPTION_KEY is required (32 bytes as 64 hex chars) and is not set",
    );
  }
  const buf = Buffer.from(hex, "hex");
  if (buf.length !== 32) {
    throw new Error(
      `ENCRYPTION_KEY must be 32 bytes (64 hex chars), got ${buf.length} bytes`,
    );
  }
  return buf;
}

const PLAINTEXT_PREFIX = "UNENCRYPTED:";

/**
 * Validate the key at startup so a misconfiguration is one clear message before
 * the server listens, rather than a warning on every secret that gets written.
 * Throws with the reason.
 */
export function assertEncryptionKeyConfigured(): void {
  getKey();
}

/**
 * Encrypt a plaintext string.
 * Returns "base64(iv):base64(authTag):base64(ciphertext)".
 * Throws if ENCRYPTION_KEY is missing or malformed.
 */
export function encrypt(plaintext: string): string {
  const key = getKey();

  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
    authTagLength: TAG_LENGTH,
  });
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return [
    iv.toString("base64"),
    authTag.toString("base64"),
    encrypted.toString("base64"),
  ].join(":");
}

/**
 * Decrypt a stored string produced by encrypt().
 * Returns the original plaintext.
 */
export function decrypt(stored: string): string {
  if (stored.startsWith(PLAINTEXT_PREFIX)) {
    return stored.slice(PLAINTEXT_PREFIX.length);
  }

  const key = getKey();

  const parts = stored.split(":");
  if (parts.length !== 3) {
    throw new Error(
      'Invalid encrypted format — expected "iv:authTag:ciphertext"',
    );
  }

  const [ivB64, authTagB64, encryptedB64] = parts;
  const iv = Buffer.from(ivB64, "base64");
  const authTag = Buffer.from(authTagB64, "base64");
  const encryptedBuf = Buffer.from(encryptedB64, "base64");

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: TAG_LENGTH,
  });
  decipher.setAuthTag(authTag);

  return (
    decipher.update(encryptedBuf).toString("utf8") + decipher.final("utf8")
  );
}
