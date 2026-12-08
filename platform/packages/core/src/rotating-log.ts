import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";

export interface RotatingLogOptions {
  maxBytes?: number;
  backups?: number;
}

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_BACKUPS = 4;

/** Append one chunk and keep a bounded set of previous log files. */
export function appendRotatingLog(
  filePath: string,
  text: string,
  options: RotatingLogOptions = {},
): void {
  if (!text) return;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const backups = options.backups ?? DEFAULT_BACKUPS;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("maxBytes must be a positive integer");
  if (!Number.isSafeInteger(backups) || backups < 0 || backups > 20) throw new Error("backups must be an integer between 0 and 20");

  mkdirSync(dirname(filePath), { recursive: true });
  const incomingBytes = Buffer.byteLength(text, "utf8");
  const currentBytes = existsSync(filePath) ? statSync(filePath).size : 0;
  if (currentBytes > 0 && currentBytes + incomingBytes > maxBytes) {
    if (backups > 0) {
      const oldest = `${filePath}.${backups}`;
      rmSync(oldest, { force: true });
      for (let index = backups - 1; index >= 1; index -= 1) {
        const source = `${filePath}.${index}`;
        if (existsSync(source)) renameSync(source, `${filePath}.${index + 1}`);
      }
      renameSync(filePath, `${filePath}.1`);
    } else {
      rmSync(filePath, { force: true });
    }
  }
  appendFileSync(filePath, text, "utf8");
}
