import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("both READMEs describe DSH-scoped isolation and peer writes, not shared overrides", () => {
  for (const path of ["README.md", "README.en.md"]) {
    const body = read(path);
    assert.ok(body.includes("plugin.dsh.recallPeerScope"), path);
    assert.ok(body.includes("plugin.dsh.peerId"), path);
    assert.doesNotMatch(body, /`plugin\.(?:peerId|recallPeerScope)`/, path);
    assert.ok(body.includes("ext-"), path);
  }
});

test("install instructions distinguish first add from updates and follow applied/nextStep", () => {
  for (const path of ["README.md", "README.en.md"]) {
    const body = read(path);
    assert.match(body, /[Uu]pdate|「更新」/, path);
    assert.ok(body.includes("nextStep"), path);
    assert.match(body, /移除|remove/, path);
    assert.doesNotMatch(body, /already-installed package requires restarting|已有同名包升级后需要重启/, path);
  }
});

test("historical screenshots are labelled and English details retain remember policy", () => {
  assert.match(read("README.md"), /历史界面示意/);
  assert.match(read("README.en.md"), /historical illustrations/);
  assert.match(read("docs/details/DETAIL.en.md"), /No remember \(the default\).*long-term memory does not depend on MCP/);
});
