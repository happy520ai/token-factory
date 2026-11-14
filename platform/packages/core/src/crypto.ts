import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const PREFIX = "v1";

/**
 * AES-256-GCM envelope for secrets at rest.
 * Master key: PLATFORM_MASTER_KEY (64 hex chars) or <dataDir>/master.key,
 * generated on first run. There is intentionally no fallback to plaintext.
 */
export class SecretBox {
  private readonly key: Buffer;

  constructor(keyHex: string) {
    if (!/^[a-f0-9]{64}$/i.test(keyHex)) {
      throw new Error("PLATFORM_MASTER_KEY must be 64 hex characters (32 bytes)");
    }
    this.key = Buffer.from(keyHex, "hex");
  }

  static load(dataDir: string, env = process.env): SecretBox {
    const fromEnv = env.PLATFORM_MASTER_KEY?.trim();
    if (fromEnv) return new SecretBox(fromEnv);
    const file = `${dataDir}/master.key`;
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) {
      writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
    }
    const key = readFileSync(file, "utf8").trim();
    return new SecretBox(key);
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [PREFIX, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(":");
  }

  decrypt(envelope: string): string {
    const [prefix, ivB64, tagB64, ciphertextB64] = envelope.split(":");
    if (prefix !== PREFIX || !ivB64 || !tagB64 || !ciphertextB64) {
      throw new Error("Unsupported secret envelope");
    }
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(ivB64, "base64url"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertextB64, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  }
}
