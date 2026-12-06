import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { KeyPool } from "./key-pool.mjs";
import { createServer } from "./server.mjs";

const pool = () => new KeyPool(["lk_mcpTestA", "lk_mcpTestB"], { startIndex: 0 });

test("stdio MCP exposes safe tools and validates structured output", async () => {
  const keyPool = pool();
  const calls = [];
  const server = createServer(keyPool, { fetchImpl: async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
    return Response.json({ answer: "grounded", sources: [{ url: "https://docs.example.test/" }] });
  } });
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map(tool => tool.name).sort(), ["linkup_fetch", "linkup_pool_status", "linkup_search"]);

    const search = await client.callTool({ name: "linkup_search", arguments: { q: "test Linkup" } });
    assert.equal(search.isError, undefined);
    assert.deepEqual(calls[0], {
      url: "https://api.linkup.so/v1/search",
      body: { q: "test Linkup", depth: "standard", outputType: "sourcedAnswer" },
      auth: "Bearer lk_mcpTestA",
    });
    assert.ok(!JSON.stringify(search).includes("lk_mcpTest"));

    const invalid = await client.callTool({ name: "linkup_search", arguments: { q: "test", outputType: "structured" } });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /structuredOutputSchema/);
    assert.equal(calls.length, 1);

    const valid = await client.callTool({ name: "linkup_search", arguments: {
      q: "test", outputType: "structured", structuredOutputSchema: JSON.stringify({ type: "object", properties: { count: { type: "integer" } } }),
    } });
    assert.equal(valid.isError, undefined);
    assert.deepEqual(calls[1].body, {
      q: "test", depth: "standard", outputType: "structured",
      structuredOutputSchema: JSON.stringify({ type: "object", properties: { count: { type: "integer" } } }),
    });

    const fetch = await client.callTool({ name: "linkup_fetch", arguments: { url: "https://example.com" } });
    assert.equal(fetch.isError, undefined);
    assert.deepEqual(calls[2].body, { url: "https://example.com", mode: "standard" });
    const badUrl = await client.callTool({ name: "linkup_fetch", arguments: { url: "file:///secret" } });
    assert.equal(badUrl.isError, true);
    assert.equal(calls.length, 3);

    const status = await client.callTool({ name: "linkup_pool_status", arguments: {} });
    assert.equal(status.isError, undefined);
    assert.equal(JSON.parse(status.content[0].text).total, 2);
    assert.ok(!JSON.stringify(status).includes("lk_mcpTest"));
  } finally {
    await client.close();
    await server.close();
  }
});

test("tool errors are concise and never expose upstream credentials or bodies", async () => {
  const secret = "lk_mcpTestA";
  const server = createServer(pool(), { fetchImpl: async () => new Response(`${secret} private detail`, { status: 401 }) });
  const client = new Client({ name: "test-client", version: "0.0.1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const response = await client.callTool({ name: "linkup_search", arguments: { q: "test" } });
    assert.equal(response.isError, true);
    assert.equal(response.content[0].text, "Linkup request failed (HTTP 401)");
    assert.ok(!JSON.stringify(response).includes(secret));
    assert.ok(!JSON.stringify(response).includes("private detail"));
  } finally {
    await client.close();
    await server.close();
  }
});
