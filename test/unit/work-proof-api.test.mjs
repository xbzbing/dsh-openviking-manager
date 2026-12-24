import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeManagerRoutes } from "../../lib/manager-api.js";
import { workProofSourceIdOfConnection } from "../../lib/work-proof-source.js";
import { managerFixtureOptions } from "../fixtures/manager-env.mjs";

const path = "/plugins/dsh-openviking-manager/api/work-proof";

async function fixture(t, {
  sessions = [], details = {}, ovcli = true, keyAccepted = true,
  workProofRecallAvailable, workProofTitleServices, archiveTitles = {}, makeStore,
  workProofTimeoutMs = 1500, officialConnection,
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-work-proof-api-")));
  const requests = [];
  let upstreamClosed = 0;
  const ovServer = createServer((req, res) => {
    res.on("close", () => { if (!res.writableEnded) upstreamClosed += 1; });
    const url = new URL(req.url, "http://localhost");
    requests.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization });
    const reply = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (!keyAccepted || req.headers.authorization !== "Bearer work-proof-dummy-key") {
      return reply(401, { status: "error", error: { message: "Invalid API Key work-proof-dummy-key" } });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/sessions") return reply(200, { status: "ok", result: sessions });
    const contextMatch = /^\/api\/v1\/sessions\/([^/]+)\/context$/.exec(url.pathname);
    if (req.method === "GET" && contextMatch) {
      const title = archiveTitles[decodeURIComponent(contextMatch[1])];
      if (title === undefined) return reply(404, { status: "error", error: { message: "no archive" } });
      return reply(200, { status: "ok", result: { latest_archive_overview: `# Working Memory\n\n## Session Title\n${title}\n\n## Current State\nWorking.` } });
    }
    const match = /^\/api\/v1\/sessions\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && match) {
      const detail = details[decodeURIComponent(match[1])];
      if (detail === undefined) return reply(404, { status: "error", error: { message: "not found" } });
      if (detail === "hang") return;
      if (typeof detail === "number") return reply(detail, { status: "error", error: { message: "boom" } });
      return reply(200, { status: "ok", result: detail });
    }
    return reply(404, { status: "error", error: { message: "unexpected" } });
  });
  await new Promise((resolve) => ovServer.listen(0, "127.0.0.1", resolve));
  const ovEndpoint = `http://127.0.0.1:${ovServer.address().port}`;
  const effectiveConnection = typeof officialConnection === "function"
    ? officialConnection({ endpoint: ovEndpoint, apiKey: "work-proof-dummy-key" })
    : officialConnection;
  const resolvedConnection = effectiveConnection ?? { url: ovEndpoint, apiKey: "work-proof-dummy-key", account: "acct", user: "alice" };
  const configPath = join(root, "ovcli.conf");
  if (ovcli) await writeFile(configPath, JSON.stringify({ url: ovEndpoint, api_key: "work-proof-dummy-key", account: "acct", user: "alice" }));
  const ledgerPath = join(root, "dsh", "plugin-data", "dsh-openviking-manager", "work-proof.json");
  const store = makeStore?.(ledgerPath);
  const routes = new Map(makeManagerRoutes(managerFixtureOptions(root, {
    ovcliPath: configPath, workProofTimeoutMs,
    ...(workProofRecallAvailable === undefined ? {} : { workProofRecallAvailable }),
    ...(workProofTitleServices === undefined ? {} : { workProofTitleServices }),
    ...(store === undefined ? {} : { workProofStore: store }),
    ...(effectiveConnection === undefined ? {} : { workProofConnection: () => effectiveConnection }),
  })).map((route) => [route.path, route.handler]));
  const app = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const handler = routes.get(url.pathname);
    if (handler) return handler(req, res);
    res.writeHead(404, { "content-type": "application/json" }).end("{}");
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    app.closeAllConnections();
    ovServer.closeAllConnections();
    await new Promise((resolve) => app.close(resolve));
    await new Promise((resolve) => ovServer.close(resolve));
    assert.equal(await realpath(root), root);
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-work-proof-api-")));
    await rm(root, { recursive: true, force: true });
  });
  const endpoint = `http://127.0.0.1:${app.address().port}`;
  const request = async (suffix = "", init = {}) => {
    const response = await fetch(endpoint + path + suffix, init);
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const writeLedger = async (ledger) => {
    await mkdir(dirname(ledgerPath), { recursive: true });
    await writeFile(ledgerPath, typeof ledger === "string" ? ledger : JSON.stringify(ledger));
  };
  const sourceId = workProofSourceIdOfConnection(resolvedConnection);
  return {
    request, writeLedger, requests, sourceId,
    endpoint: `http://127.0.0.1:${ovServer.address().port}`,
    upstreamClosed: () => upstreamClosed,
  };
}

const stamp = "2026-12-24T00:00:00.000Z";
const ledgerRow = (sessionId, fields) => ({
  sessionId, sourceId: "a".repeat(64), firstSeenAt: stamp, lastActivityAt: stamp,
  recallHits: 0, recallMisses: 0, recallErrors: 0, ...fields,
});
const ledgerFor = (f, sessions, truncated = false) => ({ version: 2, since: stamp, truncated, sessions });
const metric = (state, value) => ({ state, value });

test("GET merges server session counters with the local recall ledger and totals them", async t => {
  const f = await fixture(t, {
    sessions: [
      { session_id: "dsh-session-b", mod_time: "2026-12-24T07:00:00Z" },
      { session_id: "dsh-session-a", mod_time: "2026-12-24T08:00:00Z" },
      { session_id: "dsh-session-c", mod_time: "2026-12-24T09:00:00Z" },
      { session_id: "dsh-session-empty", mod_time: "2026-12-24T10:00:00Z" },
    ],
    details: {
      "dsh-session-a": { total_message_count: 10, commit_count: 2, last_message_at: "2026-12-24T08:00:00Z" },
      "dsh-session-b": { message_count: 5, commit_count: 0, updated_at: "2026-12-24T07:30:00Z" },
      "dsh-session-c": { total_message_count: 3, commit_count: 1, last_message_at: "2026-12-24T09:00:00Z" },
      "dsh-session-empty": { total_message_count: 0, commit_count: 0, last_message_at: "2026-12-24T10:00:00Z" },
    },
  });
  await f.writeLedger(ledgerFor(f, [
    ledgerRow("dsh-session-a", { sourceId: f.sourceId, recallHits: 2, recallMisses: 1, lastActivityAt: "2026-12-24T06:00:00.000Z" }),
    ledgerRow("dsh-session-b", { sourceId: f.sourceId, recallErrors: 2, lastActivityAt: "2026-12-24T07:10:00.000Z" }),
    ledgerRow("dsh-session-d", { sourceId: f.sourceId, recallHits: 1, lastActivityAt: "2026-12-24T07:40:00.000Z" }),
  ]));
  const response = await f.request("?limit=10");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.body.ok, true);
  const value = response.body.value;
  assert.equal(value.since, "2026-12-24T00:00:00.000Z");
  assert.deepEqual(value.ledger, { state: "ok", truncated: false });
  assert.deepEqual(value.recall, { state: "ok" });
  assert.deepEqual(
    { state: value.server.state, truncated: value.server.truncated, limit: value.server.limit, totalSessions: value.server.totalSessions, failed: value.server.failed },
    { state: "ok", truncated: false, limit: 10, totalSessions: 4, failed: 0 },
  );
  assert.deepEqual(value.sessions.map((row) => row.sessionId), ["dsh-session-c", "dsh-session-a", "dsh-session-d", "dsh-session-b"]);
  const a = value.sessions.find((row) => row.sessionId === "dsh-session-a");
  assert.equal(a.sessionTitle, null, "without a host title service the display title stays null");
  assert.deepEqual(
    { messages: a.messages, commits: a.commits, recalls: a.recalls, misses: a.recallMisses, errors: a.recallErrors },
    { messages: 10, commits: 2, recalls: 2, misses: 1, errors: 0 },
  );
  const b = value.sessions.find((row) => row.sessionId === "dsh-session-b");
  assert.equal(b.messages, null, "a missing total_message_count is unknown, not replaced by message_count");
  assert.equal(b.recallErrors, 2);
  assert.equal(b.lastActivityAt, "2026-12-24T07:30:00Z");
  const d = value.sessions.find((row) => row.sessionId === "dsh-session-d");
  assert.deepEqual({ messages: d.messages, commits: d.commits, recalls: d.recalls }, { messages: null, commits: null, recalls: 1 });
  assert.ok(!value.sessions.some((row) => row.sessionId === "dsh-session-empty"), "a session with no activity on either side is left out");
  assert.deepEqual(value.totals, {
    sessions: metric("complete", 4),
    messages: metric("partial", 13),
    commits: metric("complete", 3),
    recalls: metric("complete", 3),
    recallMisses: metric("complete", 1),
    recallErrors: metric("complete", 2),
  });
  assert.ok(f.requests.some((entry) => entry.path === "/api/v1/sessions/dsh-session-a" && entry.authorization === "Bearer work-proof-dummy-key"));
  assert.ok(!JSON.stringify(response.body).includes("work-proof-dummy-key"), "the API key never appears in the report");
});

test("limit bounds the recent server list, reports truncation and rejects invalid values", async t => {
  const details = {};
  const sessions = ["a", "b", "c"].map((suffix, index) => {
    const sessionId = `dsh-session-${suffix}`;
    details[sessionId] = { total_message_count: index + 1, commit_count: 0, last_message_at: `2026-12-24T0${index}:00:00Z` };
    return { session_id: sessionId, mod_time: `2026-12-24T0${index}:00:00Z` };
  });
  const f = await fixture(t, { sessions, details });
  const response = await f.request("?limit=1");
  assert.equal(response.status, 200);
  const value = response.body.value;
  assert.equal(value.server.truncated, true);
  assert.equal(value.server.totalSessions, 3);
  assert.equal(value.server.limit, 1);
  assert.deepEqual(value.sessions.map((row) => row.sessionId), ["dsh-session-c"]);
  assert.deepEqual(value.totals, {
    sessions: metric("partial", 1),
    messages: metric("partial", 3),
    commits: metric("partial", 0),
    recalls: metric("complete", 0),
    recallMisses: metric("complete", 0),
    recallErrors: metric("complete", 0),
  });
  assert.equal(f.requests.filter((entry) => entry.path.startsWith("/api/v1/sessions/")).length, 1, "only the considered session detail is fetched");
  for (const invalid of ["0", "-1", "abc", "501", "1.5", "1e2", " 3x "]) {
    const bad = await f.request(`?limit=${encodeURIComponent(invalid)}`);
    assert.equal(bad.status, 400, `limit=${invalid}`);
    assert.equal(bad.body.ok, false);
  }
  const method = await f.request("", { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(method.status, 405);
  const crossOrigin = await f.request("", { headers: { origin: "http://evil.example" } });
  assert.equal(crossOrigin.status, 403);
});

test("a rejected server key keeps local recall counts visible and never echoes the key", async t => {
  const f = await fixture(t, { keyAccepted: false });
  await f.writeLedger(ledgerFor(f, [ledgerRow("dsh-session-a", { sourceId: f.sourceId, recallHits: 1, recallMisses: 2 })]));
  const response = await f.request();
  assert.equal(response.status, 200);
  const value = response.body.value;
  assert.equal(value.server.state, "error");
  assert.equal(value.server.error, "http-401");
  assert.deepEqual(value.sessions.map((row) => row.sessionId), ["dsh-session-a"]);
  assert.deepEqual(
    { messages: value.sessions[0].messages, commits: value.sessions[0].commits, recalls: value.sessions[0].recalls, misses: value.sessions[0].recallMisses },
    { messages: null, commits: null, recalls: 1, misses: 2 },
  );
  assert.ok(!JSON.stringify(response.body).includes("work-proof-dummy-key"));
  assert.ok(!JSON.stringify(response.body).includes("Invalid API Key"));
});

test("a server failure keeps the current source scope and excludes other or legacy records", async t => {
  const a = "dsh-session-a";
  const f = await fixture(t, { keyAccepted: false });
  await f.writeLedger(ledgerFor(f, [
    ledgerRow(a, { sourceId: f.sourceId, recallHits: 2 }),
    ledgerRow("dsh-session-other", { sourceId: "b".repeat(64), recallHits: 99 }),
    ledgerRow(a, { sourceId: "legacy-v1", recallHits: 50 }),
  ]));
  const value = (await f.request()).body.value;
  assert.equal(value.server.state, "error");
  assert.deepEqual(value.scope, { kind: "current", excludedSessions: 2 });
  assert.deepEqual(value.sessions.map((row) => row.recalls), [2]);
  assert.deepEqual(value.totals.recalls, metric("complete", 2));
  assert.deepEqual(value.totals.sessions, metric("partial", 1));
});

test("an unconfigured endpoint reports not-configured and still serves local counts", async t => {
  const f = await fixture(t, { ovcli: false });
  await f.writeLedger(ledgerFor(f, [ledgerRow("dsh-session-a", { sourceId: f.sourceId, recallHits: 2 })]));
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.equal(response.body.value.server.state, "not-configured");
  assert.deepEqual(response.body.value.totals.recalls, metric("complete", 2));
  assert.equal(response.body.value.sessions[0].messages, null);
  assert.equal(f.requests.length, 0);
});

test("an unreadable ledger reports its state while server statistics still render", async t => {
  const f = await fixture(t, {
    sessions: [{ session_id: "dsh-session-a", mod_time: "2026-12-24T08:00:00Z" }],
    details: { "dsh-session-a": { total_message_count: 7, commit_count: 1, last_message_at: "2026-12-24T08:00:00Z" } },
  });
  await f.writeLedger("{broken");
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.value.ledger, { state: "unreadable", truncated: false });
  assert.deepEqual(response.body.value.sessions.map((row) => row.sessionId), ["dsh-session-a"]);
  assert.deepEqual(response.body.value.totals.messages, metric("complete", 7));
  assert.equal(response.body.value.sessions[0].recalls, null);
  assert.deepEqual(response.body.value.totals.recalls, metric("unavailable", null));
});

test("a failed session detail is counted and the rest of the report still renders", async t => {
  const f = await fixture(t, {
    sessions: [
      { session_id: "dsh-session-a", mod_time: "2026-12-24T08:00:00Z" },
      { session_id: "dsh-session-b", mod_time: "2026-12-24T09:00:00Z" },
      { session_id: "dsh-session-c", mod_time: "2026-12-24T10:00:00Z" },
    ],
    details: {
      "dsh-session-a": { total_message_count: 4, commit_count: 1, last_message_at: "2026-12-24T08:00:00Z" },
      "dsh-session-b": 500,
      "dsh-session-c": 404,
    },
  });
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.equal(response.body.value.server.state, "ok");
  assert.equal(response.body.value.server.failed, 1, "a missing session is absence, not a failed read");
  assert.deepEqual(response.body.value.sessions.map((row) => row.sessionId), ["dsh-session-a"]);
  assert.deepEqual(response.body.value.totals, {
    sessions: metric("partial", 1),
    messages: metric("partial", 4),
    commits: metric("partial", 1),
    recalls: metric("complete", 0),
    recallMisses: metric("complete", 0),
    recallErrors: metric("complete", 0),
  });
});

test("the server snapshot refuses redirects and reports a bounded timeout", async t => {
  const { fetchWorkProofSnapshot } = await import("../../lib/work-proof-server.js");
  const targetHits = [];
  const target = createServer((req, res) => { targetHits.push(req.url); res.writeHead(200).end("{}"); });
  await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
  const targetUrl = `http://127.0.0.1:${target.address().port}`;
  const redirector = createServer((req, res) => { res.writeHead(302, { location: `${targetUrl}/leak` }).end(); });
  await new Promise((resolve) => redirector.listen(0, "127.0.0.1", resolve));
  const hanging = createServer(() => {});
  await new Promise((resolve) => hanging.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const server of [target, redirector, hanging]) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  });
  const connection = (port) => ({ url: `http://127.0.0.1:${port}`, apiKey: "dummy-key", account: "", user: "" });
  await assert.rejects(() => fetchWorkProofSnapshot(connection(redirector.address().port)), { message: "unreachable" });
  assert.deepEqual(targetHits, [], "a configured origin change must not forward the key through a redirect");
  const started = Date.now();
  await assert.rejects(
    () => fetchWorkProofSnapshot(connection(hanging.address().port), { requestTimeoutMs: 60, totalTimeoutMs: 200 }),
    { message: "unreachable" },
  );
  assert.ok(Date.now() - started < 1500, "the snapshot stays inside its budget");
});

test("a corrupted ledger read through the in-process store is reported unreadable", async t => {
  const { WorkProofStore } = await import("../../lib/work-proof-store.js");
  let store;
  const f = await fixture(t, {
    sessions: [{ session_id: "dsh-session-a", mod_time: "2026-12-24T08:00:00Z" }],
    details: { "dsh-session-a": { total_message_count: 2, commit_count: 0, last_message_at: "2026-12-24T08:00:00Z" } },
    makeStore: (ledgerPath) => {
      mkdirSync(dirname(ledgerPath), { recursive: true });
      writeFileSync(ledgerPath, "{broken");
      store = new WorkProofStore(ledgerPath, { flushDelayMs: 60_000 });
      return store;
    },
  });
  assert.equal(store.ledgerState, "unreadable");
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.value.ledger, { state: "unreadable", truncated: false }, "the production store path surfaces the damaged ledger");
  assert.deepEqual(response.body.value.sessions.map((row) => row.sessionId), ["dsh-session-a"]);
  assert.equal(response.body.value.totals.messages.value, 2);
  await store.dispose();
});

test("a confirmed missing recall observer is reported unavailable without hiding server statistics", async t => {
  const f = await fixture(t, {
    workProofRecallAvailable: false,
    sessions: [{ session_id: "dsh-session-a", mod_time: "2026-12-24T08:00:00Z" }],
    details: { "dsh-session-a": { total_message_count: 6, commit_count: 1, last_message_at: "2026-12-24T08:00:00Z" } },
  });
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.value.recall, { state: "unavailable" });
  assert.equal(response.body.value.totals.messages.value, 6);
  assert.equal(response.body.value.sessions[0].recalls, 0);
  assert.deepEqual(response.body.value.totals.recalls, metric("unavailable", null));
});

test("GET resolves session titles from the host and leaves missing titles null", async t => {
  const a = "dsh-session-a";
  const b = "dsh-session-b";
  const f = await fixture(t, {
    sessions: [
      { session_id: a, mod_time: "2026-12-24T08:00:00Z" },
      { session_id: b, mod_time: "2026-12-24T07:00:00Z" },
      { session_id: "dsh-session-deleted", mod_time: "2026-12-24T06:00:00Z" },
    ],
    details: {
      [a]: { total_message_count: 5, commit_count: 1, last_message_at: "2026-12-24T08:00:00Z" },
      [b]: { total_message_count: 2, commit_count: 0, last_message_at: "2026-12-24T07:00:00Z" },
      "dsh-session-deleted": { total_message_count: 1, commit_count: 0, last_message_at: "2026-12-24T06:00:00Z" },
    },
    workProofTitleServices: () => ({
      sessionQuery: {
        listSessions: async () => [
          { header: { id: "session-a", version: 4 } },
          { header: { id: "session-b", version: 4 } },
        ],
      },
      sessionProjections: {
        getProjectionsFromCache(header) {
          return header.id === "session-a" ? { values: { title: "排查统计报表" } } : undefined;
        },
      },
    }),
  });
  const response = await f.request();
  assert.equal(response.status, 200);
  const rows = response.body.value.sessions;
  assert.equal(rows.find((row) => row.sessionId === a).sessionTitle, "排查统计报表");
  assert.equal(rows.find((row) => row.sessionId === b).sessionTitle, null);
  assert.equal(rows.find((row) => row.sessionId === "dsh-session-deleted").sessionTitle, null);
  assert.equal(response.body.value.totals.messages.value, 8);
});

test("the host's recall availability check is evaluated per request and failures are unavailable", async t => {
  let calls = 0;
  let fail = false;
  const f = await fixture(t, {
    workProofRecallAvailable: () => {
      calls += 1;
      if (fail) throw new Error("gate unavailable");
      return true;
    },
  });
  const first = await f.request();
  assert.deepEqual(first.body.value.recall, { state: "ok" });
  fail = true;
  const second = await f.request();
  assert.deepEqual(second.body.value.recall, { state: "unavailable" });
  assert.equal(calls, 2);
});

test("missing local titles fall back to the server archive's Session Title", async t => {
  const a = "dsh-session-a";
  const b = "dsh-session-b";
  const f = await fixture(t, {
    sessions: [
      { session_id: a, mod_time: "2026-12-24T08:00:00Z" },
      { session_id: b, mod_time: "2026-12-24T07:00:00Z" },
    ],
    details: {
      [a]: { total_message_count: 4, commit_count: 0, last_message_at: "2026-12-24T08:00:00Z" },
      [b]: { total_message_count: 2, commit_count: 0, last_message_at: "2026-12-24T07:00:00Z" },
    },
    archiveTitles: { [a]: "来自归档的会话名" },
    workProofTitleServices: () => ({ sessionQuery: { listSessions: async () => [] } }),
  });
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.equal(response.body.value.sessions.find((row) => row.sessionId === a).sessionTitle, "来自归档的会话名");
  assert.equal(response.body.value.sessions.find((row) => row.sessionId === b).sessionTitle, null);
  const contexts = f.requests.filter((entry) => entry.path.endsWith("/context"));
  assert.deepEqual(contexts.map((entry) => entry.path).sort(), [
    `/api/v1/sessions/${a}/context`,
    `/api/v1/sessions/${b}/context`,
  ]);
  assert.ok(contexts.every((entry) => entry.authorization === "Bearer work-proof-dummy-key"));
});

test("a successful detail with omitted counters stays visible as unknown rather than becoming zero", async t => {
  const a = "dsh-session-unknown";
  const f = await fixture(t, {
    sessions: [{ session_id: a, mod_time: "2026-12-24T08:00:00Z" }],
    details: { [a]: {} },
  });
  const response = await f.request();
  assert.equal(response.status, 200);
  const value = response.body.value;
  assert.equal(value.sessions.length, 1, "a listed session is not hidden only because its counters are absent");
  assert.deepEqual(
    { messages: value.sessions[0].messages, commits: value.sessions[0].commits, lastActivityAt: value.sessions[0].lastActivityAt },
    { messages: null, commits: null, lastActivityAt: "2026-12-24T08:00:00Z" },
  );
  assert.deepEqual(value.totals.messages, metric("unavailable", null));
  assert.deepEqual(value.totals.commits, metric("unavailable", null));
  assert.deepEqual(value.totals.recalls, metric("complete", 0));
});

test("all failed details produce an unavailable total with a gap, not a zero total", async t => {
  const sessions = ["a", "b"].map((suffix, index) => ({ session_id: `dsh-session-${suffix}`, mod_time: `2026-12-24T0${index}:00:00Z` }));
  const f = await fixture(t, { sessions, details: { "dsh-session-a": 500, "dsh-session-b": 503 } });
  const value = (await f.request()).body.value;
  assert.equal(value.server.state, "ok");
  assert.equal(value.server.failed, 2);
  assert.equal(value.sessions.length, 0);
  assert.deepEqual(value.totals.messages, metric("unavailable", null));
  assert.deepEqual(value.totals.commits, metric("unavailable", null));
  assert.deepEqual(value.totals.recalls, metric("complete", 0));
});

test("only DSH sessions on the current account are counted and fetched", async t => {
  const f = await fixture(t, {
    sessions: [
      { session_id: "dsh-session-a", mod_time: "2026-12-24T08:00:00Z" },
      { session_id: "mcp-session-other", mod_time: "2026-12-24T09:00:00Z" },
    ],
    details: { "dsh-session-a": { total_message_count: 4, commit_count: 1 } },
  });
  const value = (await f.request()).body.value;
  assert.equal(value.server.totalSessions, 1);
  assert.equal(value.server.ignoredSessions, 1);
  assert.deepEqual(value.sessions.map((row) => row.sessionId), ["dsh-session-a"]);
  assert.ok(!f.requests.some((entry) => entry.path.includes("mcp-session-other")));
});

test("recall rows from another source or an unlabelled v1 ledger never join current server data", async t => {
  const a = "dsh-session-a";
  const f = await fixture(t, {
    sessions: [{ session_id: a, mod_time: "2026-12-24T08:00:00Z" }],
    details: { [a]: { total_message_count: 10, commit_count: 2 } },
    workProofRecallAvailable: false,
  });
  await f.writeLedger(ledgerFor(f, [
    ledgerRow(a, { sourceId: f.sourceId, recallHits: 2 }),
    ledgerRow(a, { sourceId: "b".repeat(64), recallHits: 99 }),
    ledgerRow(a, { sourceId: "legacy-v1", recallHits: 50 }),
    ledgerRow("dsh-session-other-only", { sourceId: "b".repeat(64), recallHits: 7 }),
  ]));
  const value = (await f.request()).body.value;
  assert.deepEqual(value.scope, { kind: "current", excludedSessions: 3 });
  assert.equal(value.sessions.length, 1, "excluded sources do not create or overwrite rows");
  assert.equal(value.sessions[0].recalls, 2);
  assert.equal(value.sessions[0].messages, 10);
  assert.deepEqual(value.totals.recalls, metric("partial", 2));
  assert.deepEqual(value.totals.messages, metric("complete", 10));
  assert.equal(value.totals.sessions.state, "complete");
  assert.ok(!f.requests.some((entry) => entry.path.includes("other-only")), "other-source ids never spend server detail budget");
});

test("the connection resolved by the official plugin drives both source identity and server reads", async t => {
  const a = "dsh-session-a";
  const f = await fixture(t, {
    officialConnection: ({ endpoint, apiKey }) => ({
      url: endpoint, apiKey, account: "official-env-account", user: "official-env-user",
    }),
    sessions: [{ session_id: a, mod_time: "2026-12-24T08:00:00Z" }],
    details: { [a]: { total_message_count: 4, commit_count: 1 } },
  });
  assert.notEqual(f.sourceId, workProofSourceIdOfConnection({
    url: f.endpoint, account: "acct", user: "alice",
  }), "the fixture really contrasts the official env identity with ovcli.conf");
  await f.writeLedger(ledgerFor(f, [ledgerRow(a, { sourceId: f.sourceId, recallHits: 3 })]));
  const value = (await f.request()).body.value;
  assert.deepEqual(value.scope, { kind: "current", excludedSessions: 0 });
  assert.equal(value.sessions[0].recalls, 3);
  assert.equal(value.sessions[0].messages, 4);
  assert.deepEqual(value.totals.recalls, metric("complete", 3));
});

test("an unscoped ledger keeps same-id rows from different sources separate and never calls the server", async t => {
  const a = "dsh-session-a";
  const f = await fixture(t, { ovcli: false });
  await f.writeLedger(ledgerFor(f, [
    ledgerRow(a, { sourceId: "a".repeat(64), recallHits: 2, lastActivityAt: "2026-12-24T08:00:00Z" }),
    ledgerRow(a, { sourceId: "b".repeat(64), recallHits: 3, lastActivityAt: "2026-12-24T09:00:00Z" }),
  ]));
  const value = (await f.request()).body.value;
  assert.deepEqual(value.scope, { kind: "unscoped", excludedSessions: 0 });
  assert.deepEqual(value.sessions.map((row) => row.recalls), [3, 2]);
  assert.ok(value.sessions.every((row) => row.messages === null));
  assert.deepEqual(value.totals.recalls, metric("complete", 5));
  assert.equal(f.requests.length, 0);
});

test("retention eviction makes recall totals and row values lower bounds", async t => {
  const f = await fixture(t, {
    workProofPath: undefined,
  });
  await f.writeLedger(ledgerFor(f, [ledgerRow("dsh-session-a", { sourceId: f.sourceId, recallHits: 4 })], true));
  const value = (await f.request()).body.value;
  assert.deepEqual(value.ledger, { state: "ok", truncated: true });
  assert.deepEqual(value.totals.recalls, metric("partial", 4));
  assert.equal(value.sessions[0].recalls, 4);
});

test("an unreadable ledger with an unavailable server reports unknown sessions instead of zero", async t => {
  const f = await fixture(t, { keyAccepted: false });
  await f.writeLedger("{broken");
  const value = (await f.request()).body.value;
  assert.deepEqual(value.ledger, { state: "unreadable", truncated: false });
  assert.equal(value.sessions.length, 0);
  assert.deepEqual(value.totals.sessions, metric("unavailable", null));
  assert.deepEqual(value.totals.recalls, metric("unavailable", null));
});

test("an invalid list mod_time is not forwarded as a display timestamp", async t => {
  const a = "dsh-session-a";
  const f = await fixture(t, {
    sessions: [{ session_id: a, mod_time: "not-a-timestamp" }],
    details: { [a]: {} },
  });
  const value = (await f.request()).body.value;
  assert.equal(value.sessions.length, 1);
  assert.equal(value.sessions[0].lastActivityAt, null);
});

test("pages are read on the server, clamped to the last page and titles only query that page", async t => {
  const sessions = [];
  const details = {};
  for (let index = 0; index < 24; index += 1) {
    const id = `dsh-session-${String(index).padStart(2, "0")}`;
    sessions.push({ session_id: id, mod_time: `2026-12-24T${String(index).padStart(2, "0")}:00:00Z` });
    details[id] = { total_message_count: index + 1, commit_count: 0 };
  }
  const f = await fixture(t, { sessions, details, archiveTitles: {} });
  let value = (await f.request()).body.value;
  assert.deepEqual({ page: value.page, pageSize: value.pageSize, totalPages: value.totalPages, rows: value.sessions.length }, { page: 1, pageSize: 10, totalPages: 3, rows: 10 });
  assert.deepEqual(value.totals.sessions, metric("complete", 24));
  value = (await f.request("?page=2")).body.value;
  assert.equal(value.page, 2);
  assert.equal(value.sessions.length, 10);
  value = (await f.request("?page=99")).body.value;
  assert.equal(value.page, 3, "an out-of-range page clamps to the authoritative last page");
  assert.equal(value.sessions.length, 4);
  for (const invalid of ["0", "-1", "1.5", "1e2", "abc"]) {
    assert.equal((await f.request(`?page=${encodeURIComponent(invalid)}`)).status, 400, `page=${invalid}`);
  }

  const withTitles = await fixture(t, {
    sessions, details,
    workProofTitleServices: () => ({
      sessionQuery: {
        listSessions: async () => sessions.map((session) => ({ header: { id: session.session_id.replace(/^dsh-/, "") } })),
      },
    }),
  });
  await withTitles.request("?page=2");
  const contexts = withTitles.requests.filter((entry) => entry.path.endsWith("/context"));
  assert.equal(contexts.length, 10, "only the ten missing titles on the requested page use archive context");
  assert.ok(contexts.every((entry) => {
    const index = Number(entry.path.match(/dsh-session-(\d+)/)?.[1]);
    return index >= 4 && index <= 13;
  }), "the first page's sessions are not title-fetched while viewing page two");
});

test("a hanging host title lookup is bounded by the same route budget and counts still return", async t => {
  const sessions = [];
  const details = {};
  for (let index = 0; index < 12; index += 1) {
    const id = `dsh-session-${index}`;
    sessions.push({ session_id: id, mod_time: `2026-12-24T08:${String(index).padStart(2, "0")}:00Z` });
    details[id] = { total_message_count: 1, commit_count: 0 };
  }
  const f = await fixture(t, {
    sessions, details, workProofTimeoutMs: 350,
    workProofTitleServices: () => ({ sessionQuery: { listSessions: async () => new Promise(() => {}) } }),
  });
  const started = Date.now();
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.ok(Date.now() - started < 1_200, "the whole route, not only individual fetches, stays bounded");
  assert.equal(response.body.value.server.state, "ok");
  assert.equal(response.body.value.sessions.length, 10);
  assert.ok(response.body.value.sessions.every((row) => row.sessionTitle === null));
});

test("disconnecting the caller aborts outbound detail requests", async t => {
  const ids = ["dsh-session-a", "dsh-session-b"];
  const f = await fixture(t, {
    sessions: ids.map((session_id) => ({ session_id, mod_time: "2026-12-24T08:00:00Z" })),
    details: { "dsh-session-a": "hang", "dsh-session-b": "hang" },
    workProofTimeoutMs: 5_000,
  });
  const controller = new AbortController();
  const pending = f.request("", { signal: controller.signal }).catch((error) => error);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (f.requests.some((entry) => entry.path.endsWith("/dsh-session-a") || entry.path.endsWith("/dsh-session-b"))) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  controller.abort();
  await pending;
  for (let attempt = 0; attempt < 50 && f.upstreamClosed() === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(f.upstreamClosed() > 0, "the aborted route cancels its in-flight upstream reads");
});
