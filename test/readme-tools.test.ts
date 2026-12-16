import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DemoZoomRoomsClient } from "../src/client.ts";
import { createServer, TOOL_NAMES } from "../src/server.ts";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : words.indexOf(s.toLowerCase()));

const listTools = async () => {
  const server = createServer({ client: new DemoZoomRoomsClient(), source: "demo" });
  const client = new Client({ name: "readme-test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  await client.close();
  return tools;
};

test("README read-only line matches the server: the count, the annotation and the one tool that is not read-only", async () => {
  const tools = await listTools();
  const notReadOnly = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
  const m = readme.match(/\*\*Read-only toward Zoom\.\*\*[^\n]*?(\w+) of the (\w+) tools are annotated `readOnlyHint: true`; `([^`]+)` is not\b/i);
  assert.ok(m, "read-only line reads 'N of the M tools are annotated `readOnlyHint: true`; `name` is not'");
  assert.equal(num(m[2] ?? ""), tools.length, "total tool count matches the server");
  assert.equal(num(m[1] ?? ""), tools.length - notReadOnly.length, "read-only count matches the annotations");
  assert.deepEqual([m[3]], notReadOnly, "the tool named as not read-only is the only one without readOnlyHint: true");
});

test("README tools table lists every tool once, and nothing else", () => {
  const section = (readme.split("## Tools")[1] ?? "").split("\n## ")[0] ?? "";
  // Any first-column code cell counts, so a name with digits or capitals is never skipped (Codex review of e15ba53).
  const rows = [...section.matchAll(/^\| `([^`]+)` \|/gm)].map((r) => r[1]);
  assert.deepEqual([...rows].sort(), [...TOOL_NAMES].sort());
});
