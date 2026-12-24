import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeManagerRoutes } from "../../lib/manager-api.js";
import { managerFixtureOptions } from "../fixtures/manager-env.mjs";

const path = "/plugins/dsh-openviking-manager/api/work-proof";

async function fixture(t, {
  sessions = [], details = {}, ovcli = true, keyAccepted = true,
  workProofRecallAvailable, workProofTitleServices, archiveTitles = {}, makeStore,
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-work-proof-api-")));
  const requests = [];
  const ovServer = createServer((req, res) => {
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
      if (typeof detail === "number") return reply(detail, { status: "error", error: { message: "boom" } });
      return reply(200, { status: "ok", result: detail });
    }
    return reply(404, { status: "error", error: { message: "unexpected" } });
  });
  await new Promise((resolve) => ovServer.listen(0, "127.0.0.1", resolve));
  const ovEndpoint = `http://127.0.0.1:${ovServer.address().port}`;
  const configPath = join(root, "ovcli.conf");
  if (ovcli) await writeFile(configPath, JSON.stringify({ url: ovEndpoint, api_key: "work-proof-dummy-key", account: "acct", user: "alice" }));
  const ledgerPath = join(root, "dsh", "plugin-data", "dsh-openviking-manager", "work-proof.json");
  const store = makeStore?.(ledgerPath);
  const routes = new Map(makeManagerRoutes(managerFixtureOptions(root, {
    ovcliPath: configPath, workProofTimeoutMs: 1500,
    ...(workProofRecallAvailable === undefined ? {} : { workProofRecallAvailable }),
    ...(workProofTitleServices === undefined ? {} : { workProofTitleServices }),
    ...(store === undefined ? {} : { workProofStore: store }),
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
  return { request, writeLedger, requests };
}

const stamp = "2026-12-24T00:00:00.000Z";
const ledgerRow = (sessionId, fields) => ({
  sessionId, firstSeenAt: stamp, lastActivityAt: stamp, recallHits: 0, recallMisses: 0, recallErrors: 0, ...fields,
});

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
  await f.writeLedger({
    version: 1, since: "2026-12-24T00:00:00.000Z",
    sessions: [
      ledgerRow("dsh-session-a", { recallHits: 2, recallMisses: 1, lastActivityAt: "2026-12-24T06:00:00.000Z" }),
      ledgerRow("dsh-session-b", { recallErrors: 2, lastActivityAt: "2026-12-24T07:10:00.000Z" }),
      ledgerRow("dsh-session-d", { recallHits: 1, lastActivityAt: "2026-12-24T07:40:00.000Z" }),
    ],
  });
  const response = await f.request("?limit=10");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.body.ok, true);
  const value = response.body.value;
  assert.equal(value.since, "2026-12-24T00:00:00.000Z");
  assert.deepEqual(value.ledger, { state: "ok" });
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
  assert.deepEqual(value.totals, { sessions: 4, messages: 13, commits: 3, recalls: 3, recallMisses: 1, recallErrors: 2 });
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
  assert.deepEqual(value.totals, { sessions: 1, messages: 3, commits: 0, recalls: 0, recallMisses: 0, recallErrors: 0 });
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
  await f.writeLedger({ version: 1, since: stamp, sessions: [ledgerRow("dsh-session-a", { recallHits: 1, recallMisses: 2 })] });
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

test("an unconfigured endpoint reports not-configured and still serves local counts", async t => {
  const f = await fixture(t, { ovcli: false });
  await f.writeLedger({ version: 1, since: stamp, sessions: [ledgerRow("dsh-session-a", { recallHits: 2 })] });
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.equal(response.body.value.server.state, "not-configured");
  assert.equal(response.body.value.totals.recalls, 2);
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
  assert.deepEqual(response.body.value.ledger, { state: "unreadable" });
  assert.deepEqual(response.body.value.sessions.map((row) => row.sessionId), ["dsh-session-a"]);
  assert.equal(response.body.value.totals.messages, 7);
  assert.equal(response.body.value.sessions[0].recalls, 0);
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
  assert.deepEqual(response.body.value.totals, { sessions: 1, messages: 4, commits: 1, recalls: 0, recallMisses: 0, recallErrors: 0 });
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
  assert.deepEqual(response.body.value.ledger, { state: "unreadable" }, "the production store path surfaces the damaged ledger");
  assert.deepEqual(response.body.value.sessions.map((row) => row.sessionId), ["dsh-session-a"]);
  assert.equal(response.body.value.totals.messages, 2);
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
  assert.equal(response.body.value.totals.messages, 6);
  assert.equal(response.body.value.sessions[0].recalls, 0);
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
  assert.equal(response.body.value.totals.messages, 8);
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
