import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEGACY_WORK_PROOF_SOURCE,
  MAX_WORK_PROOF_SESSIONS,
  WORK_PROOF_VERSION,
  WorkProofStore,
  parseWorkProofLedger,
  resolveWorkProofPath,
} from "../../lib/work-proof-store.js";

const SOURCE_A = "a".repeat(64);
const SOURCE_B = "b".repeat(64);
const stamp = "2026-12-24T08:00:00.000Z";

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "ovm-work-proof-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const observe = (sessionId, recall, sourceId = SOURCE_A) => ({ sessionId, sourceId, recall });
const legacyRow = (fields = {}) => ({
  sessionId: "dsh-session-a", firstSeenAt: stamp, lastActivityAt: stamp,
  recallHits: 1, recallMisses: 0, recallErrors: 0, ...fields,
});

test("resolveWorkProofPath lives under the manager's plugin-data directory", () => {
  assert.equal(resolveWorkProofPath({ DSH_HOME: "/tmp/dsh-home" }), "/tmp/dsh-home/plugin-data/dsh-openviking-manager/work-proof.json");
});

test("records sourced recall outcomes per session, writes atomically and reloads", async t => {
  const dir = await scratch(t);
  const path = join(dir, "work-proof.json");
  const clock = Date.parse(stamp);
  const store = new WorkProofStore(path, { now: () => new Date(clock), flushDelayMs: 60_000 });
  assert.equal(store.ledgerState, "ok");
  store.record(observe("dsh-session-a", "hit"));
  store.record(observe("dsh-session-a", "hit"));
  store.record(observe("dsh-session-a", "miss"));
  store.record(observe("dsh-session-b", "error"));
  store.record(observe("dsh-session-a", "hit", SOURCE_B));
  const before = store.snapshot();
  assert.equal(before.version, WORK_PROOF_VERSION);
  assert.equal(before.version, 2);
  assert.equal(before.truncated, false);
  assert.equal(before.since, stamp);
  assert.equal(before.sessions.length, 3, "the same session id on two sources stays separate");
  const a = before.sessions.find((session) => session.sessionId === "dsh-session-a" && session.sourceId === SOURCE_A);
  assert.deepEqual(
    { hits: a.recallHits, misses: a.recallMisses, errors: a.recallErrors },
    { hits: 2, misses: 1, errors: 0 },
  );
  await store.flush();
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored, before, "the ledger holds opaque sources, counts and timestamps only");
  assert.ok(!JSON.stringify(stored).includes("prompt"));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const reloaded = new WorkProofStore(path, { now: () => new Date(clock + 60_000), flushDelayMs: 60_000 });
  assert.deepEqual(reloaded.snapshot(), before);
  await reloaded.dispose();
});

test("coalesces debounced writes, concurrent flushes and disposal without losing the final count", async t => {
  const dir = await scratch(t);
  const path = join(dir, "nested", "work-proof.json");
  const store = new WorkProofStore(path, { flushDelayMs: 10 });
  store.record(observe("dsh-session-a", "hit"));
  let stored;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      stored = JSON.parse(await readFile(path, "utf8"));
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.equal(stored.sessions[0].recallHits, 1);
  store.record(observe("dsh-session-a", "miss"));
  const flushes = [store.flush(), store.flush(), store.flush()];
  store.record(observe("dsh-session-a", "hit"));
  await Promise.all(flushes);
  await store.flush();
  const final = JSON.parse(await readFile(path, "utf8"));
  assert.equal(final.sessions[0].recallHits, 2);
  assert.equal(final.sessions[0].recallMisses, 1);
  await store.dispose();
  store.record(observe("dsh-session-a", "hit"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(JSON.parse(await readFile(path, "utf8")).sessions[0].recallHits, 2, "a disposed store records nothing");
  await store.dispose();
});

test("ignores malformed or unsourced observations", async t => {
  const dir = await scratch(t);
  const store = new WorkProofStore(join(dir, "work-proof.json"), { flushDelayMs: 60_000 });
  store.record(observe("", "hit"));
  store.record(observe("x".repeat(513), "hit"));
  store.record(observe("dsh-session-a", "hit", ""));
  store.record({ sessionId: "dsh-session-a", recall: "hit" });
  store.record(observe("dsh-session-a", "unknown"));
  store.record(observe("dsh-session-a", "hit"));
  store.record(observe("dsh-session-b", "miss"));
  const snapshot = store.snapshot();
  assert.deepEqual(snapshot.sessions.map((session) => session.sessionId).sort(), ["dsh-session-a", "dsh-session-b"]);
  assert.equal(snapshot.sessions.find((session) => session.sessionId === "dsh-session-a").recallHits, 1);
  assert.equal(snapshot.sessions.find((session) => session.sessionId === "dsh-session-b").recallMisses, 1);
  await store.dispose();
});

test("evicts the least recently active sessions beyond the cap and marks the history incomplete", async t => {
  const dir = await scratch(t);
  let tick = 0;
  const store = new WorkProofStore(join(dir, "work-proof.json"), {
    now: () => new Date(Date.UTC(2026, 0, 1) + (tick++) * 1000),
    flushDelayMs: 60_000,
  });
  for (let index = 0; index < MAX_WORK_PROOF_SESSIONS + 5; index += 1) {
    store.record(observe(`dsh-session-${String(index).padStart(3, "0")}`, "hit", index % 2 === 0 ? SOURCE_A : SOURCE_B));
  }
  const snapshot = store.snapshot();
  assert.equal(snapshot.sessions.length, MAX_WORK_PROOF_SESSIONS);
  assert.equal(snapshot.truncated, true);
  assert.ok(!snapshot.sessions.some((session) => session.sessionId === "dsh-session-000"));
  assert.ok(snapshot.sessions.some((session) => session.sessionId === "dsh-session-304"));
  await store.dispose();
});

test("a damaged or unknown-version ledger is reported unreadable and rebuilt from a new write", async t => {
  const dir = await scratch(t);
  const path = join(dir, "work-proof.json");
  await writeFile(path, "{not json");
  const store = new WorkProofStore(path, { flushDelayMs: 60_000 });
  assert.deepEqual(store.snapshot().sessions, []);
  assert.equal(store.ledgerState, "unreadable");
  store.record(observe("dsh-session-a", "hit"));
  await store.flush();
  const rewritten = JSON.parse(await readFile(path, "utf8"));
  assert.equal(rewritten.version, 2);
  assert.equal(rewritten.sessions.length, 1);
  assert.equal(rewritten.sessions[0].recallHits, 1);
  assert.equal(store.ledgerState, "ok");
  await store.dispose();
  assert.throws(() => parseWorkProofLedger({ version: 3, since: stamp, truncated: false, sessions: [] }, stamp));
});

test("v1 rows stay as unattributed legacy records instead of being guessed into a source", () => {
  const ledger = parseWorkProofLedger({ version: 1, since: stamp, sessions: [legacyRow()] }, stamp);
  assert.deepEqual(ledger, {
    version: 2,
    since: stamp,
    truncated: false,
    sessions: [{ ...legacyRow(), sourceId: LEGACY_WORK_PROOF_SOURCE }],
  });
});

test("v2 parsing validates counters, sources, retention and duplicate keys", () => {
  const now = stamp;
  assert.deepEqual(parseWorkProofLedger({}, now), { version: 2, since: now, truncated: false, sessions: [] });
  const valid = {
    version: 2, since: now, truncated: false,
    sessions: [{ ...legacyRow({ sessionId: "s" }), sourceId: SOURCE_A }],
  };
  assert.equal(parseWorkProofLedger(valid, now).sessions.length, 1);
  assert.throws(() => parseWorkProofLedger({ ...valid, since: "not-a-date" }, now));
  assert.throws(() => parseWorkProofLedger({ ...valid, truncated: "yes" }, now));
  assert.throws(() => parseWorkProofLedger({ ...valid, sessions: [{ ...valid.sessions[0], sourceId: "" }] }, now));
  assert.throws(() => parseWorkProofLedger({ ...valid, sessions: [{ ...valid.sessions[0], recallHits: -1 }] }, now));
  assert.throws(() => parseWorkProofLedger({ ...valid, sessions: [{ ...valid.sessions[0], recallErrors: "1" }] }, now));
  assert.throws(() => parseWorkProofLedger({ ...valid, sessions: [{ ...valid.sessions[0], sessionId: "" }] }, now));
  const duplicated = parseWorkProofLedger({ ...valid, sessions: [valid.sessions[0], valid.sessions[0]] }, now);
  assert.equal(duplicated.sessions.length, 1);
  const twoSources = parseWorkProofLedger({ ...valid, sessions: [valid.sessions[0], { ...valid.sessions[0], sourceId: SOURCE_B }] }, now);
  assert.equal(twoSources.sessions.length, 2, "one id on two sources is two records");
  const oversized = parseWorkProofLedger({
    ...valid,
    sessions: Array.from({ length: MAX_WORK_PROOF_SESSIONS + 1 }, (_, index) => ({
      ...valid.sessions[0], sessionId: `s-${index}`, lastActivityAt: new Date(Date.parse(now) - index * 1000).toISOString(),
    })),
  }, now);
  assert.equal(oversized.sessions.length, MAX_WORK_PROOF_SESSIONS);
  assert.equal(oversized.truncated, true);
  const unsorted = parseWorkProofLedger({
    ...valid,
    sessions: [
      { ...valid.sessions[0], sessionId: "older", lastActivityAt: "2026-12-23T08:00:00.000Z" },
      { ...valid.sessions[0], sessionId: "newer", lastActivityAt: now },
    ],
  }, now);
  assert.deepEqual(unsorted.sessions.map((session) => session.sessionId), ["newer", "older"]);
});
