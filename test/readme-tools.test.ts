import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOOL_NAMES } from "../src/server.ts";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : words.indexOf(s.toLowerCase()));

test("README read-only line names the real tool count", () => {
  const m = readme.match(/\*\*Read-only toward Zoom\.\*\*[^\n]*?(\w+) of the (\w+) tools/i);
  assert.ok(m, "read-only line with 'N of the M tools' is present");
  assert.equal(num(m[2] ?? ""), TOOL_NAMES.length, "total tool count matches the server");
  assert.equal(num(m[1] ?? ""), TOOL_NAMES.length - 1, "all but what_changed are read-only");
});

test("README tools table lists every tool once, and nothing else", () => {
  const section = (readme.split("## Tools")[1] ?? "").split("\n## ")[0] ?? "";
  const rows = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((r) => r[1]);
  assert.deepEqual([...rows].sort(), [...TOOL_NAMES].sort());
});
