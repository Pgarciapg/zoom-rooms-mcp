// Every installed copy stays past the known advisories (2026-12-04), read from package-lock.json so nested copies count:
// MCP SDK GHSA-46jr-4wx8-v453 and four more, fixed in 1.32.2; cross-spawn GHSA-ghv9-86vm-4v8m, fixed in 7.1.0;
// zod GHSA-mrhx-c7xc-m3w5, fixed in 4.6.6.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f: string) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));
const EXACT = /^(\d+)\.(\d+)\.(\d+)$/;
/** Plain x.y.z only: a range, a prerelease or build tag is never taken as meeting a floor. */
export const atLeast = (v: string, min: string): boolean => {
  const a = EXACT.exec(v), b = EXACT.exec(min);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  return true;
};
const copies = (name: string) =>
  Object.entries(read("package-lock.json").packages as Record<string, { version: string }>)
    .filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`))
    .map(([path, p]) => [path, p.version] as const);

for (const [name, floor] of [["@modelcontextprotocol/sdk", "1.32.2"], ["cross-spawn", "7.1.0"], ["zod", "4.6.6"]] as const) {
  test(`every installed ${name} is at least ${floor}`, () => {
    const found = copies(name);
    assert.ok(found.length > 0, `${name} is in the lockfile`);
    for (const [path, v] of found) assert.ok(atLeast(v, floor), `${path} is ${v}`);
  });
}

test("package.json pins the SDK and zod at exact fixed versions", () => {
  const deps = read("package.json").dependencies;
  assert.ok(atLeast(deps["@modelcontextprotocol/sdk"], "1.32.2"), deps["@modelcontextprotocol/sdk"]);
  assert.ok(atLeast(deps.zod, "4.6.6"), deps.zod);
});

test("the version check takes plain versions only", () => {
  assert.equal(atLeast("1.32.2", "1.32.2"), true);
  assert.equal(atLeast("1.33.0", "1.32.2"), true);
  assert.equal(atLeast("1.32.1", "1.32.2"), false);
  assert.equal(atLeast("7.0.7", "7.1.0"), false);
  for (const bad of ["2.x", "^1.33.0", "1.33.0-rc.1", "1.32.2+build.1", ">=1.32.2", ""]) assert.equal(atLeast(bad, "1.32.2"), false, bad);
});
