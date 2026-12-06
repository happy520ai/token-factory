import { importKeys } from "./key-pool.mjs";

try {
  if (process.argv.length > 2 || process.stdin.isTTY) {
    throw new Error("Read keys from standard input, not command-line arguments");
  }
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 1_000_000) throw new Error("Input too large");
  }
  const keys = input.trim().startsWith("[") ? JSON.parse(input) : input.split(/\s+/).filter(Boolean);
  console.log(JSON.stringify(importKeys(keys)));
} catch {
  console.error("Key import failed. Supply a JSON array or whitespace-separated Linkup keys on standard input; existing keys were not intentionally replaced.");
  process.exitCode = 1;
}
