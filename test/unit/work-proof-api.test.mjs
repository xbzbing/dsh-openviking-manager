import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeManagerRoutes } from "../../lib/manager-api.js";
import { managerFixtureOptions } from "../fixtures/manager-env.mjs";

const path = "/plugins/dsh-openviking-manager/api/work-proof";
const at = (date, hour = 12) => new Date(2026, 2, date, hour).toISOString();
const today = "2026-03-10";
const all = { capture: true, recall: true, commit: true, skip: true };
const snapshot = (changes = {}) => ({ since: at(1), slot: "stable", health: "ok", capabilities: { ...all }, days: [], recent: [], ...changes });
const day = (day, counts, sessions = [], changes = {}) => ({ day, counts, sessions, incomplete: [], truncated: false, ...changes });
const row = (sessionId, counts, lastAt = at(10)) => ({ sessionId, counts, lastAt });
const metric = (state, value) => ({ state, value });

async function server(t, handler) {
  const instance = createServer(handler);
  await new Promise(resolve => instance.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    instance.closeAllConnections();
    await new Promise(resolve => instance.close(resolve));
  });
  return `http://127.0.0.1:${instance.address().port}`;
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-instance-report-")));
  t.after(async () => {
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-instance-report-")));
    assert.equal(await realpath(root), root);
    await rm(root, { recursive: true, force: true });
  });
  const upstream = [];
  const endpoint = await server(t, (req, res) => {
    upstream.push(req.url);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", result: [{ session_id: "dsh-other-instance" }] }));
  });
  const config = join(root, "ovcli.conf");
  await writeFile(config, JSON.stringify({ url: endpoint, api_key: "dummy-report-test", account: "same", user: "same" }));
  const old = join(root, "dsh", "plugin-data", "dsh-openviking-manager", "work-proof.json");
  await mkdir(dirname(old), { recursive: true });
  await writeFile(old, JSON.stringify({ version: 1, since: at(1), sessions: [{ sessionId: "dsh-legacy", firstSeenAt: at(1), lastActivityAt: at(10), recallHits: 999, recallMisses: 0, recallErrors: 0 }] }));
  const request = async (store, extra = {}) => {
    const routes = makeManagerRoutes(managerFixtureOptions(root, {
      ovcliPath: config, workProofNow: () => new Date(at(10)), workProofStore: store, ...extra,
    }));
    const handler = routes.find(route => route.path === path).handler;
    const base = await server(t, handler);
    return async (query = "", init) => {
      const response = await fetch(base + path + query, init);
      return { status: response.status, headers: response.headers, body: await response.json() };
    };
  };
  return { request, upstream };
}

test("two live instances using the same endpoint, identity and home never query upstream or share report data", async t => {
  const f = await fixture(t);
  const a = snapshot(), b = snapshot();
  const readA = await f.request({ snapshot: () => a });
  const readB = await f.request({ snapshot: () => b });
  const before = (await readA()).body.value;
  b.days = [day(today, { sent: 17 }, [row("only-in-b", { sent: 17 })])];
  b.recent = [{ at: at(10), sessionId: "only-in-b", metric: "sent", count: 17 }];
  for (const query of ["", "?page=4", "?page=1"]) assert.deepEqual((await readA(query)).body.value, before);
  const own = (await readB()).body.value;
  assert.deepEqual(own.totals.sent, metric("complete", 17));
  assert.deepEqual(own.sessions.map(s => s.sessionId), ["only-in-b"]);
  assert.equal(own.sessions[0].title, null);
  assert.deepEqual(before.totals.sessions, metric("complete", 0));
  assert.deepEqual(before.recent, []);
  assert.deepEqual(f.upstream, [], "report/refresh/pagination must not query OpenViking, even for missing titles");
});

test("a missing store never reads a legacy ledger, queries a configured endpoint, or returns a real zero", async t => {
  const f = await fixture(t);
  const response = await (await f.request(undefined))();
  assert.equal(response.status, 200);
  assert.equal(response.body.value.health, "unreadable");
  assert.deepEqual(response.body.value.totals.sent, metric("unavailable", null));
  assert.deepEqual(response.body.value.sessions, []);
  assert.deepEqual(f.upstream, []);
});

test("today and seven local calendar dates select distinct session activity, management totals and recent events", async t => {
  const f = await fixture(t);
  const book = snapshot({ days: [
    day("2026-03-03", { sent: 100 }, [row("old", { sent: 100 }, at(3))]),
    day("2026-03-04", { sent: 5, commitEnd: 2 }, [row("same", { sent: 5, commitEnd: 2 }, at(4))]),
    day(today, { sent: 2, commitCompact: 1, configSaved: 9, reloadFailed: 1 }, [row("same", { sent: 2, commitCompact: 1 })]),
  ], recent: [
    { at: at(10), metric: "configSaved", count: 1 }, { at: at(4), metric: "sent", count: 5, sessionId: "same" },
    { at: at(3), metric: "sent", count: 100, sessionId: "old" },
  ] });
  const read = await f.request({ snapshot: () => book });
  const one = (await read()).body.value, week = (await read("?range=7d")).body.value;
  assert.equal(one.range, "today");
  assert.deepEqual(one.totals.sent, metric("complete", 2));
  assert.deepEqual(week.totals.sent, metric("complete", 7));
  assert.deepEqual(week.totals.sessions, metric("complete", 1));
  assert.deepEqual(week.totals.commits, metric("complete", 3));
  assert.deepEqual(week.totals.configSaved, metric("complete", 9));
  assert.deepEqual(week.totals.reloadFailed, metric("complete", 1));
  assert.deepEqual(week.sessions[0], { sessionId: "same", lastAt: at(10), title: null, counts: { sent: 7, commitEnd: 2, commitCompact: 1 } });
  assert.deepEqual(one.recent, book.recent.slice(0, 1));
  assert.deepEqual(week.recent, book.recent.slice(0, 2));
});

test("an unsupported metric, a coverage gap and lost detail have independent lower bounds", async t => {
  const f = await fixture(t);
  const book = snapshot({ capabilities: { ...all, commit: false }, days: [day(today,
    { sent: 30, queued: 2, recallHit: 5 }, [row("retained", { sent: 1 })], { incomplete: ["recall"], truncated: true })] });
  const read = await f.request({ snapshot: () => book });
  const { totals, sessionDetailsTruncated } = (await read()).body.value;
  assert.deepEqual(totals.sent, metric("complete", 30));
  assert.deepEqual(totals.queued, metric("complete", 2));
  assert.deepEqual(totals.sessions, metric("partial", 1));
  assert.ok(sessionDetailsTruncated);
  assert.deepEqual(totals.recallHit, metric("partial", 5));
  assert.deepEqual(totals.recallError, metric("unavailable", null));
  assert.deepEqual(totals.commits, metric("unavailable", null));
  assert.deepEqual(totals.modeFailed, metric("complete", 0));
  book.health = "writeError";
  assert.deepEqual((await read()).body.value.totals.sent, metric("partial", 30));
});

test("page is clamped and authoritative title reads only receive this page's native DSH ids", async t => {
  const f = await fixture(t);
  const sessions = Array.from({ length: 12 }, (_, index) => row(`dsh-native-${String(index).padStart(2, "0")}`, { queued: 1 }));
  const calls = [];
  const book = snapshot({ days: [day(today, { queued: 12 }, sessions)] });
  const read = await f.request({ snapshot: () => book }, { workProofTitleServices: () => ({ sessionQuery: {
    listSessions: async () => sessions.map(({ sessionId }) => ({ header: { id: sessionId } })),
    readTitleSnapshots: async ids => {
      calls.push(ids);
      return ids.map(sessionId => ({ sessionId, status: "fulfilled", value: { title: { title: `Title: ${sessionId}` } } }));
    },
  } }) });
  const value = (await read("?page=100")).body.value;
  assert.deepEqual([value.page, value.totalPages, value.pageSize], [2, 2, 10]);
  assert.deepEqual(value.sessions.map(r => r.title), ["Title: dsh-native-10", "Title: dsh-native-11"]);
  assert.deepEqual(calls, [["dsh-native-10", "dsh-native-11"]]);
  assert.deepEqual(f.upstream, []);
});

test("an unclean writer leaves management and guard counts as lower bounds for the affected period", async t => {
  const fixtureState = await fixture(t);
  const book = snapshot({ days: [day("2026-03-09", { configSaved: 1, toolDenied: 3 }, [], { managementIncomplete: true })] });
  const read = await fixtureState.request({ snapshot: () => book });
  const week = (await read("?range=7d")).body.value;
  assert.deepEqual(week.totals.configSaved, metric("partial", 1));
  assert.deepEqual(week.totals.toolDenied, metric("partial", 3));
  assert.deepEqual(week.totals.modeChanged, metric("unavailable", null));
  assert.deepEqual((await read()).body.value.totals.modeChanged, metric("complete", 0));
});

test("work-proof remains same-origin, GET-only, no-store and validates its local selectors", async t => {
  const f = await fixture(t);
  let reads = 0;
  const read = await f.request({ snapshot: () => { reads++; return snapshot(); } });
  assert.equal((await read("", { method: "POST" })).status, 405);
  assert.equal((await read("", { headers: { origin: "http://outside.example" } })).status, 403);
  for (const query of ["?range=all", "?page=0", "?page=3.2", "?page=9007199254740992", "?slot=b", "?limit=5", "?range=today&range=7d"]) {
    assert.equal((await read(query)).status, 400, query);
  }
  assert.equal(reads, 0);
  assert.deepEqual((await read("?cwd=%2Fother-workspace")).body.value, (await read()).body.value);
  assert.match((await read()).headers.get("cache-control"), /no-store/);
});

test("disconnect aborts an in-flight local title lookup", async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers(), aborted = Promise.withResolvers();
  const read = await f.request({ snapshot: () => snapshot({ days: [day(today, { sent: 1 }, [row("local", { sent: 1 })])] }) }, {
    workProofTimeoutMs: 30_000, workProofTitleServices: () => ({ sessionQuery: {
      listSessions: (_signal) => { started.resolve(); _signal.addEventListener("abort", aborted.resolve, { once: true }); return new Promise(() => {}); },
    } }),
  });
  const controller = new AbortController();
  const outstanding = assert.rejects(read("", { signal: controller.signal }), { name: "AbortError" });
  await started.promise;
  controller.abort();
  await outstanding;
  await aborted.promise;
});
