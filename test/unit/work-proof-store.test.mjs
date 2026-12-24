import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_WORK_PROOF_SESSIONS,
  WorkProofStore,
  parseWorkProofLedger,
  resolveWorkProofPath,
} from "../../lib/work-proof-store.js";

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "ovm-work-proof-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("resolveWorkProofPath lives under the manager's plugin-data directory", () => {
  assert.equal(resolveWorkProofPath({ DSH_HOME: "/tmp/dsh-home" }), "/tmp/dsh-home/plugin-data/dsh-openviking-manager/work-proof.json");
});

test("records recall outcomes per session, writes atomically and reloads", async t => {
  const dir = await scratch(t);
  const path = join(dir, "work-proof.json");
  const clock = Date.parse("2026-12-24T08:00:00.000Z");
  const store = new WorkProofStore(path, { now: () => new Date(clock), flushDelayMs: 60_000 });
  assert.equal(store.ledgerState, "ok", "a missing ledger starts empty and healthy");
  store.record({ sessionId: "dsh-session-a", recall: "hit" });
  store.record({ sessionId: "dsh-session-a", recall: "hit" });
  store.record({ sessionId: "dsh-session-a", recall: "miss" });
  store.record({ sessionId: "dsh-session-b", recall: "error" });
  const before = store.snapshot();
  assert.equal(before.version, 1);
  assert.equal(before.since, "2026-12-24T08:00:00.000Z");
  assert.equal(before.sessions.length, 2);
  const a = before.sessions.find((session) => session.sessionId === "dsh-session-a");
  assert.deepEqual(
    { hits: a.recallHits, misses: a.recallMisses, errors: a.recallErrors },
    { hits: 2, misses: 1, errors: 0 },
  );
  await store.flush();
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored, before, "the written ledger holds counts and timestamps only");
  assert.ok(!JSON.stringify(stored).includes("prompt"));
  const mode = (await stat(path)).mode & 0o777;
  assert.equal(mode, 0o600, "the private ledger keeps the manager file permissions");

  const reloaded = new WorkProofStore(path, { now: () => new Date(clock + 60_000), flushDelayMs: 60_000 });
  assert.deepEqual(reloaded.snapshot(), before);
  await reloaded.dispose();
});

test("coalesces debounced writes and disposal flushes the final count", async t => {
  const dir = await scratch(t);
  const path = join(dir, "nested", "work-proof.json");
  const store = new WorkProofStore(path, { flushDelayMs: 10 });
  store.record({ sessionId: "dsh-session-a", recall: "hit" });
  let stored;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      stored = JSON.parse(await readFile(path, "utf8"));
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.equal(stored.sessions[0].recallHits, 1, "the debounced write lands without a manual flush");
  store.record({ sessionId: "dsh-session-a", recall: "miss" });
  await store.dispose();
  const final = JSON.parse(await readFile(path, "utf8"));
  assert.equal(final.sessions[0].recallHits, 1);
  assert.equal(final.sessions[0].recallMisses, 1, "disposal writes counters still waiting for the debounce");
  store.record({ sessionId: "dsh-session-a", recall: "hit" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(JSON.parse(await readFile(path, "utf8")).sessions[0].recallHits, 1, "a disposed store records nothing");
  await store.dispose();
});

test("ignores malformed observations and keeps sessions separate", async t => {
  const dir = await scratch(t);
  const store = new WorkProofStore(join(dir, "work-proof.json"), { flushDelayMs: 60_000 });
  store.record({ sessionId: "", recall: "hit" });
  store.record({ sessionId: "x".repeat(513), recall: "hit" });
  store.record({ sessionId: "dsh-session-a", recall: "unknown" });
  store.record({ sessionId: "dsh-session-a", recall: "hit" });
  store.record({ sessionId: "dsh-session-b", recall: "miss" });
  const snapshot = store.snapshot();
  assert.deepEqual(snapshot.sessions.map((session) => session.sessionId).sort(), ["dsh-session-a", "dsh-session-b"]);
  const a = snapshot.sessions.find((session) => session.sessionId === "dsh-session-a");
  const b = snapshot.sessions.find((session) => session.sessionId === "dsh-session-b");
  assert.equal(a.recallHits, 1);
  assert.equal(a.recallMisses, 0);
  assert.equal(b.recallMisses, 1);
  assert.equal(b.recallHits, 0);
  await store.dispose();
});

test("evicts the least recently active sessions beyond the cap", async t => {
  const dir = await scratch(t);
  let tick = 0;
  const store = new WorkProofStore(join(dir, "work-proof.json"), {
    now: () => new Date(Date.UTC(2026, 0, 1) + (tick++) * 1000),
    flushDelayMs: 60_000,
  });
  for (let index = 0; index < MAX_WORK_PROOF_SESSIONS + 5; index += 1) {
    store.record({ sessionId: `session-${String(index).padStart(3, "0")}`, recall: "hit" });
  }
  const snapshot = store.snapshot();
  assert.equal(snapshot.sessions.length, MAX_WORK_PROOF_SESSIONS);
  assert.ok(!snapshot.sessions.some((session) => session.sessionId === "session-000"));
  assert.ok(snapshot.sessions.some((session) => session.sessionId === "session-304"));
  assert.ok(snapshot.sessions.some((session) => session.sessionId === "session-005"));
  await store.dispose();
});

test("a damaged or unsupported ledger is rebuilt instead of blocking the plugin", async t => {
  const dir = await scratch(t);
  const path = join(dir, "work-proof.json");
  await writeFile(path, "{not json");
  const store = new WorkProofStore(path, { flushDelayMs: 60_000 });
  assert.deepEqual(store.snapshot().sessions, []);
  assert.equal(store.ledgerState, "unreadable", "a corrupted file is surfaced, not silently treated as ok");
  store.record({ sessionId: "dsh-session-a", recall: "hit" });
  await store.flush();
  const rewritten = JSON.parse(await readFile(path, "utf8"));
  assert.equal(rewritten.sessions.length, 1);
  assert.equal(rewritten.sessions[0].recallHits, 1);
  assert.equal(store.ledgerState, "ok", "a successfully rewritten ledger is healthy again");
  await store.dispose();
});

test("parseWorkProofLedger rejects invalid counters rather than coercing them", () => {
  const now = "2026-12-24T08:00:00.000Z";
  assert.deepEqual(parseWorkProofLedger({}, now), { version: 1, since: now, sessions: [] });
  const valid = {
    version: 1, since: now,
    sessions: [{ sessionId: "s", firstSeenAt: now, lastActivityAt: now, recallHits: 1, recallMisses: 0, recallErrors: 0 }],
  };
  assert.equal(parseWorkProofLedger(valid, now).sessions.length, 1);
  assert.throws(() => parseWorkProofLedger({ ...valid, version: 2 }, now));
  assert.throws(() => parseWorkProofLedger({ ...valid, since: "not-a-date" }, now));
  assert.throws(() => parseWorkProofLedger({ ...valid, sessions: [{ ...valid.sessions[0], recallHits: -1 }] }, now));
  assert.throws(() => parseWorkProofLedger({ ...valid, sessions: [{ ...valid.sessions[0], recallErrors: "1" }] }, now));
  assert.throws(() => parseWorkProofLedger({ ...valid, sessions: [{ ...valid.sessions[0], sessionId: "" }] }, now));
  const duplicated = parseWorkProofLedger({ ...valid, sessions: [valid.sessions[0], valid.sessions[0]] }, now);
  assert.equal(duplicated.sessions.length, 1, "a repeated session id is not double counted");
  const unsorted = parseWorkProofLedger({
    ...valid,
    sessions: [
      { ...valid.sessions[0], sessionId: "older", lastActivityAt: "2026-12-23T08:00:00.000Z" },
      { ...valid.sessions[0], sessionId: "newer", lastActivityAt: now },
    ],
  }, now);
  assert.deepEqual(unsorted.sessions.map((session) => session.sessionId), ["newer", "older"]);
});
