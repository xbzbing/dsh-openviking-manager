import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("source-derived OpenViking patterns retain their Apache license and shipped notices", () => {
  assert.equal(read("licenses/openviking-apache-2.0.txt"), read("node_modules/@openviking/dsh-memory-plugin/LICENSE"));
  assert.match(read("THIRD_PARTY_NOTICES.md"), /OpenViking/);
  assert.match(read("THIRD_PARTY_NOTICES.md"), /Changes in this project/);
  const files = JSON.parse(read("package.json")).files;
  assert.ok(files.includes("THIRD_PARTY_NOTICES.md"));
  assert.ok(files.includes("licenses/*.txt"));
});
