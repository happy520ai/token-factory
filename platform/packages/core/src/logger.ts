import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

const MAX_LOG_BYTES = 5 * 1024 * 1024;

export type LogLevel = "info" | "warn" | "error";

/** Simple append-only logger with one-file rotation at 5 MB. */
export class Logger {
  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
  }

  private write(level: LogLevel, scope: string, message: string): void {
    const line = `${new Date().toISOString()} ${level.toUpperCase()} [${scope}] ${message}\n`;
    try {
      if (statSync(this.file).size > MAX_LOG_BYTES) {
        renameSync(this.file, `${this.file}.1`);
      }
    } catch {
      // file does not exist yet
    }
    appendFileSync(this.file, line, { encoding: "utf8" });
    if (level === "error") console.error(line.trimEnd());
    else console.log(line.trimEnd());
  }

  info(scope: string, message: string): void {
    this.write("info", scope, message);
  }

  warn(scope: string, message: string): void {
    this.write("warn", scope, message);
  }

  error(scope: string, message: string): void {
    this.write("error", scope, message);
  }

  /** Return the last `lines` lines of this log file, oldest first. */
  tail(lines = 200): string[] {
    try {
      const content = readFileSync(this.file, "utf8");
      return content.split(/\r?\n/).filter(Boolean).slice(-lines);
    } catch {
      return [];
    }
  }
}
