import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rmdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ActivityStore } from "../../lib/activity-store.js";

const all = { capture: true, recall: true, commit: true, skip: true };
const unit = { metric: "sent", count: 1, sessionId: "native-session" };
async function fixture(t, slot) {
  const home = await mkdtemp(join(tmpdir(), "ovm-local-activity-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { DSH_HOME: home, ...(slot === undefined ? {} : { OVM_STATS_SLOT: slot }) };
  return { home, env, root: join(home, "plugin-data", "dsh-openviking-manager") };
}

test("implicit stores sharing a home never share counters or create files", async t => {
  const { env, home } = await fixture(t);
  const a = new ActivityStore({ env }); const b = new ActivityStore({ env });
  a.record(unit); assert.equal(a.snapshot().slot, "runtime");
  assert.equal(b.snapshot().recent.length, 0);
  await Promise.all([a.dispose(), b.dispose()]); assert.deepEqual(await readdir(home), []);
});

test("stable slots restore only their own ledger, and never import the old ledger", async t => {
  const { env, root } = await fixture(t, "web-a");
  await mkdir(root, { recursive: true });
  const legacy = join(root, "work-proof.json"); await writeFile(legacy, "do not parse me");
  const a = new ActivityStore({ env }); a.setCoverage(all); a.record(unit); await a.dispose();
  const b = new ActivityStore({ env: { ...env, OVM_STATS_SLOT: "web-b" } });
  assert.deepEqual(b.snapshot().recent, []); await b.dispose();
  const reloaded = new ActivityStore({ env });
  assert.equal(reloaded.snapshot().recent[0].sessionId, "native-session");
  assert.equal(reloaded.snapshot().days[0].counts.sent, 1); await reloaded.dispose();
  const path = join(root, "activity-v1", Buffer.from("web-a").toString("hex"), "ledger.json");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(path, ".."))).mode & 0o777, 0o700);
  assert.equal(await readFile(legacy, "utf8"), "do not parse me");
  await writeFile(path, "{\"unknown\":\"sensitive\"}");
  const damaged = new ActivityStore({ env }); assert.equal(damaged.snapshot().health, "unreadable");
  damaged.record(unit); await damaged.dispose(); assert.equal(await readFile(path, "utf8"), '{"unknown":"sensitive"}');
});

test("slot lease is exclusive across processes, releases on crash and clean remount", async t => {
  const { env } = await fixture(t, "test");
  const module = new URL("../../lib/activity-store.js", import.meta.url).href;
  const script = `import {ActivityStore} from ${JSON.stringify(module)}; const store=new ActivityStore(); store.setCoverage(${JSON.stringify(all)}); store.record(${JSON.stringify(unit)}); await store.flush(); process.send(store.snapshot().health); process.on('message',()=>{});`;
  const child = fork("", [], { execArgv: ["--input-type=module", "--eval", script], env: { ...process.env, ...env }, silent: true });
  t.after(() => { child.kill("SIGKILL"); });
  assert.deepEqual(await once(child, "message"), ["ok", undefined]);
  const contender = new ActivityStore({ env }); contender.record(unit);
  assert.equal(contender.snapshot().health, "conflict"); assert.deepEqual(contender.snapshot().recent, []);
  await contender.dispose(); const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
  const reloaded = new ActivityStore({ env }); assert.equal(reloaded.snapshot().health, "ok");
  assert.equal(reloaded.snapshot().days[0].counts.sent, 1);
  reloaded.record(unit); await reloaded.dispose(); reloaded.record(unit);
  const next = new ActivityStore({ env }); assert.equal(next.snapshot().days[0].counts.sent, 2); await next.dispose();
});

test("local days roll over, unavailable groups are sticky, and admin operations do not create session rows", async () => {
  let at = new Date(2026, 0, 30, 23, 59);
  const store = new ActivityStore({ env: {}, now: () => at });
  store.setCoverage({ ...all, capture: false });
  store.record({ metric: "modeChanged", count: 1, sessionId: "admin-only", secret: "irrelevant" });
  at = new Date(2026, 0, 31, 0, 1); store.setCoverage(all); store.record(unit); store.record(unit);
  let days = store.snapshot().days;
  assert.deepEqual(days.map(day => day.day).sort(), ["2026-01-30", "2026-01-31"]);
  assert.deepEqual(days.find(day => day.day === "2026-01-30").sessions, []);
  assert.ok(days.every(day => day.incomplete.includes("capture")));
  assert.equal(days.find(day => day.day === "2026-01-31").sessions[0].counts.sent, 2);
  assert.ok(!JSON.stringify(store.snapshot()).includes("irrelevant"));
  at = new Date(2026, 1, 7, 8); store.record(unit); days = store.snapshot().days;
  assert.ok(days.every(day => day.day >= "2026-02-01")); assert.equal(store.snapshot().recent.length, 1);
  await store.dispose();
});

test("bound recent events and daily detail, not daily totals; validate runtime inputs", async () => {
  const store = new ActivityStore({ env: {} }); store.setCoverage(all);
  store.record({ metric: "__proto__", count: 1 }); store.record({ metric: "sent", count: NaN });
  for (let index = 0; index < 240; index++) store.record({ ...unit, sessionId: `row-${index}` });
  store.record({ ...unit, sessionId: "row-0", reason: "not-a-reason", text: "must not leak" });
  const snap = store.snapshot(); const day = snap.days[0];
  assert.equal(day.sessions.length, 200); assert.equal(day.counts.sent, 241); assert.equal(day.truncated, true);
  assert.equal(day.sessions.find(row => row.sessionId === "row-0").counts.sent, 2);
  assert.equal(snap.recent.length, 100); assert.ok(!JSON.stringify(snap).includes("must not leak"));
  snap.days[0].counts.sent = 900; assert.equal(store.snapshot().days[0].counts.sent, 241);
  await store.dispose();
});

test("invalid explicit slot does not silently use another slot or accept traversal", async t => {
  const { env, home } = await fixture(t, "../alias");
  const store = new ActivityStore({ env }); store.record(unit);
  assert.equal(store.snapshot().health, "unreadable"); assert.deepEqual(store.snapshot().recent, []);
  await store.dispose(); assert.deepEqual(await readdir(home), []);
});

test("different stable slots can write concurrently without sharing a local day or native session", async t => {
  const { env } = await fixture(t, "Web");
  const first = new ActivityStore({ env });
  const second = new ActivityStore({ env: { ...env, OVM_STATS_SLOT: "web" } });
  first.setCoverage(all); second.setCoverage(all);
  first.record(unit); second.record({ ...unit, count: 5 });
  assert.equal(first.snapshot().health, "ok"); assert.equal(second.snapshot().health, "ok");
  assert.equal(first.snapshot().days[0].counts.sent, 1); assert.equal(second.snapshot().days[0].counts.sent, 5);
  await Promise.all([first.dispose(), second.dispose()]);
});

test("remount marks the unobserved interval, not later fully observed days", async t => {
  const { env } = await fixture(t, "recover");
  let clock = new Date(2026, 0, 5, 20);
  const options = { env, now: () => clock };
  const first = new ActivityStore(options); first.setCoverage(all); first.record(unit); await first.dispose();
  clock = new Date(2026, 0, 7, 8);
  const next = new ActivityStore(options); next.setCoverage(all); next.record({ ...unit, metric: "skip", reason: "off", stage: "prompt" });
  clock = new Date(2026, 0, 8, 8); next.record(unit);
  const snapshot = next.snapshot();
  for (const key of ["2026-01-05", "2026-01-06", "2026-01-07"]) {
    assert.deepEqual(snapshot.days.find(item => item.day === key).incomplete, Object.keys(all));
  }
  assert.deepEqual(snapshot.days.find(item => item.day === "2026-01-08").incomplete, []);
  assert.equal(snapshot.recent[1].reason, "off"); assert.equal(snapshot.recent[1].stage, "prompt");
  assert.equal(snapshot.since, new Date(2026, 0, 5, 20).toISOString()); await next.dispose();
});

test("disk failure degrades telemetry only and a later flush retries all pending observations", async t => {
  const { env, root } = await fixture(t, "retry");
  const store = new ActivityStore({ env }); store.setCoverage(all);
  const path = join(root, "activity-v1", Buffer.from("retry").toString("hex"), "ledger.json");
  await mkdir(path);
  store.record(unit); await store.flush(); assert.equal(store.snapshot().health, "writeError");
  assert.equal(store.snapshot().days[0].counts.sent, 1);
  await rmdir(path);
  const saving = store.flush(); store.record(unit); store.record(unit);
  await Promise.all([saving, store.flush(), store.dispose()]);
  const reloaded = new ActivityStore({ env }); assert.equal(reloaded.snapshot().health, "ok");
  assert.equal(reloaded.snapshot().days[0].counts.sent, 3); await reloaded.dispose();
});

test("first unflushed management event lost to process exit leaves durable uncertainty", async t => {
  const { env } = await fixture(t, "fresh-crash");
  const module = new URL("../../lib/activity-store.js", import.meta.url).href;
  const start = new Date(2026, 0, 5, 20).toISOString();
  const script = `import {ActivityStore} from ${JSON.stringify(module)}; const store=new ActivityStore({now:()=>new Date(${JSON.stringify(start)}),flushDelayMs:60000}); store.record({metric:'toolDenied',sessionId:'native',count:1}); process.exit(store.snapshot().health==='ok'?0:1);`;
  const child = fork("", [], { execArgv: ["--input-type=module", "--eval", script], env: { ...process.env, ...env }, silent: true });
  assert.equal((await once(child, "exit"))[0], 0);
  let clock = new Date(2026, 0, 6, 10);
  const reloaded = new ActivityStore({ env, now: () => clock }); reloaded.setCoverage(all);
  const snap = reloaded.snapshot(); assert.equal(snap.health, "ok"); assert.equal(snap.since, start);
  for (const key of ["2026-01-05", "2026-01-06"]) {
    const day = snap.days.find(item => item.day === key);
    assert.equal(day?.managementIncomplete, true); assert.deepEqual(day.incomplete, Object.keys(all));
  }
  clock = new Date(2026, 0, 7, 8); reloaded.record(unit);
  assert.ok(!reloaded.snapshot().days.find(item => item.day === "2026-01-07").managementIncomplete);
  await reloaded.dispose();
});

for (const inFlight of [false, true]) {
  test(`clean shutdown records actual close time after idle days (pending flush=${inFlight})`, async t => {
    const { env } = await fixture(t, "clean");
    let clock = new Date(2026, 0, 1, 12);
    const options = { env, now: () => clock };
    const first = new ActivityStore(options); first.setCoverage(all); first.record(unit);
    const pending = first.flush(); if (!inFlight) await pending;
    clock = new Date(2026, 0, 4, 8); await Promise.all([first.dispose(), pending]);
    clock = new Date(2026, 0, 6, 8); const next = new ActivityStore(options); next.setCoverage(all);
    const days = next.snapshot().days;
    for (const key of ["2026-01-01", "2026-01-02", "2026-01-03"]) {
      assert.deepEqual(days.find(day => day.day === key)?.incomplete ?? [], []);
    }
    assert.ok(days.every(day => !day.managementIncomplete));
    assert.ok(days.find(day => day.day === "2026-01-05").incomplete.includes("capture"));
    await next.dispose();
  });
}
