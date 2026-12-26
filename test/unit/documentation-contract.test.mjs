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

test("current statistics docs describe the local instance, not the former server counters", () => {
  for (const [path, scope] of [
    ["README.md", /本实例|当前 DSH 实例/],
    ["README.en.md", /this DSH instance/i],
    ["docs/details/DETAIL.zh.md", /本实例|当前 DSH 实例/],
    ["docs/details/DETAIL.en.md", /this DSH instance/i],
  ]) {
    const body = read(path);
    assert.match(body, scope, path);
    assert.doesNotMatch(body, /`total_message_count`|`commit_count`/, path);
    if (path.startsWith("README")) assert.ok(body.includes("OVM_STATS_SLOT"), path);
  }
});


test("the docs keep off available independently of read-only capability", () => {
  for (const [path, phrase] of [
    ["README.md", "始终改为关闭；只有官方策略服务在场时才能改为只读"],
    ["README.en.md", "can always make subagents or automation off, and can make them read-only only with the official policy service"],
    ["docs/details/DETAIL.zh.md", "始终改为关闭，官方 1.0.8+ 策略服务可用时还可改为只读"],
    ["docs/details/DETAIL.en.md", "can always set subagents or automation to off, and can make them read-only when the official 1.0.8+ policy service is available"],
    ["src/client/locales/zh.ts", "默认模式始终可改为关闭，官方 1.0.8+ 策略服务可用时还可改为只读"],
    ["src/client/locales/en.ts", "defaults can always be set to off, and to read-only when the official 1.0.8+ policy service is available"],
  ]) assert.ok(read(path).includes(phrase), path);
});
