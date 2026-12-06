import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const config = JSON.parse(readFileSync(join(homedir(), ".zcode", "cli", "config.json"), "utf8"));
const entry = config.mcp?.servers?.linkup;
assert.equal(entry?.type, "stdio", "Linkup stdio MCP configuration is required");
const client = new Client({ name: "linkup-verification", version: "0.1.0" });
const transport = new StdioClientTransport({ command: entry.command, args: entry.args, cwd: entry.cwd, env: entry.env, stderr: "pipe" });
let errorOutput = "";
transport.stderr?.on("data", chunk => { errorOutput += chunk; });
try {
  await client.connect(transport);
  const tools = await client.listTools();
  const names = tools.tools.map(tool => tool.name).sort();
  assert.deepEqual(names, ["linkup_fetch", "linkup_pool_status", "linkup_search"]);
  const status = await client.callTool({ name: "linkup_pool_status", arguments: {} });
  assert.ok(!status.isError, "Local key-pool status must succeed");
  const before = JSON.parse(status.content[0].text);
  console.log(JSON.stringify({ connected: true, tools: names, keyCount: before.total, eligibleKeys: before.available }));
  if (process.argv.includes("--live")) {
    for (const [name, args] of [
      ["linkup_search", { q: "Linkup API official documentation search fetch", depth: "standard", outputType: "sourcedAnswer", maxChars: 2000 }],
      ["linkup_fetch", { url: "https://example.com/", mode: "standard", maxChars: 2000 }],
    ]) {
      const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
      assert.ok(!response.isError, response.content?.[0]?.text ?? `${name} failed`);
      assert.ok(response.content?.[0]?.text?.length > 0);
      console.log(JSON.stringify({ tool: name, ok: true, returnedChars: response.content[0].text.length }));
    }
    const after = JSON.parse((await client.callTool({ name: "linkup_pool_status", arguments: {} })).content[0].text);
    console.log(JSON.stringify({ successfulCalls: after.keys.reduce((sum, key) => sum + key.successes, 0), keysUsed: after.keys.filter(key => key.requests > 0).length }));
  }
} catch (error) {
  console.error(error.message);
  if (errorOutput) console.error("MCP process reported a startup error; inspect the local process without printing secret-store contents");
  process.exitCode = 1;
} finally {
  await client.close();
  await transport.close();
}
