// Installed versions stay past the known advisories (2026-12-04): MCP SDK GHSA-46jr-4wx8-v453 and four more fixed in
// 1.32.2; cross-spawn GHSA-ghv9-86vm-4v8m fixed after 7.0.6. zod GHSA-mrhx-c7xc-m3w5 fixed in 4.6.6.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const version = (pkg: string) => JSON.parse(readFileSync(new URL(`../node_modules/${pkg}/package.json`, import.meta.url), "utf8")).version as string;
const atLeast = (v: string, min: string) => {
  const a = v.split(".").map(Number), b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
};

test("MCP SDK is at least 1.32.2", () => assert.ok(atLeast(version("@modelcontextprotocol/sdk"), "1.32.2"), version("@modelcontextprotocol/sdk")));
test("zod is at least 4.6.6 (GHSA-mrhx-c7xc-m3w5)", () => assert.ok(atLeast(version("zod"), "4.6.6"), version("zod")));
test("cross-spawn is past 7.0.6", () => assert.ok(atLeast(version("cross-spawn"), "7.0.7"), version("cross-spawn")));
test("package.json pins the SDK at a fixed version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(atLeast(pkg.dependencies["@modelcontextprotocol/sdk"], "1.32.2"));
});
