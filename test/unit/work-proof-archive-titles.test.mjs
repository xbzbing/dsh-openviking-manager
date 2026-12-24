import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { archiveSessionTitle, fetchWorkProofArchiveTitles } from "../../lib/work-proof-server.js";

test("archiveSessionTitle reads only a bounded Session Title heading", () => {
  assert.equal(archiveSessionTitle("# Working Memory\n\n## Session Title\n  排查统计报表  \n\n## Current State\nWorking."), "排查统计报表");
  assert.equal(archiveSessionTitle("## Session Title:\r\n核对召回\r\n"), "核对召回");
  assert.equal(archiveSessionTitle("## Session Title\n\n## Current State\nWorking."), null);
  assert.equal(archiveSessionTitle("## Current State\nWorking."), null);
  assert.equal(archiveSessionTitle("## Session Title\n## Current State\nWorking."), null);
  assert.equal(archiveSessionTitle(null), null);
  const capped = archiveSessionTitle(`## Session Title\n${"字".repeat(300)}`);
  assert.equal(Array.from(capped).length, 240);
  assert.ok(capped.endsWith("…"));
  assert.equal(archiveSessionTitle("## Session Title\nline\u0000one\nline\u0007two"), "line one");
});

test("archive titles are read only from the configured origin and bad responses are ignored", async t => {
  const requests = [];
  let redirectedHits = 0;
  const target = createServer((req, res) => { redirectedHits += 1; res.writeHead(200, { "content-type": "application/json" }).end("{}"); });
  await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
  const targetUrl = `http://127.0.0.1:${target.address().port}`;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push({ path: url.pathname, search: url.search, authorization: req.headers.authorization });
    if (url.pathname === "/api/v1/sessions/dsh-session-a/context") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        status: "ok",
        result: { latest_archive_overview: "# Working Memory\n\n## Session Title\n来自归档的名称\n\n## Current State\nWorking." },
      }));
    } else if (url.pathname === "/api/v1/sessions/dsh-session-b/context") {
      res.writeHead(302, { location: `${targetUrl}/leak` }).end();
    } else if (url.pathname === "/api/v1/sessions/dsh-session-c/context") {
      res.writeHead(200, { "content-type": "application/json" }).end("{not json");
    } else {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ status: "error" }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    target.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => target.close(resolve));
  });
  const titles = await fetchWorkProofArchiveTitles({
    url: `http://127.0.0.1:${server.address().port}`,
    apiKey: "archive-dummy-key",
    account: "acct",
    user: "alice",
  }, ["dsh-session-a", "dsh-session-b", "dsh-session-c", "dsh-session-a"], {
    requestTimeoutMs: 500,
    totalTimeoutMs: 2_000,
  });
  assert.deepEqual([...titles], [["dsh-session-a", "来自归档的名称"]]);
  assert.equal(redirectedHits, 0, "a redirect must never forward the key to another origin");
  assert.ok(requests.every((entry) => entry.search === "?token_budget=16000"));
  assert.ok(requests.every((entry) => entry.authorization === "Bearer archive-dummy-key"));
  assert.equal(requests.filter((entry) => entry.path.endsWith("dsh-session-a/context")).length, 1, "duplicate ids are requested once");
});

test("archive title reads stay inside their time budget", async t => {
  const hanging = createServer(() => {});
  await new Promise((resolve) => hanging.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    hanging.closeAllConnections();
    await new Promise((resolve) => hanging.close(resolve));
  });
  const started = Date.now();
  const titles = await fetchWorkProofArchiveTitles({
    url: `http://127.0.0.1:${hanging.address().port}`,
    apiKey: "archive-dummy-key",
    account: "",
    user: "",
  }, ["dsh-session-a", "dsh-session-b"], { requestTimeoutMs: 60, totalTimeoutMs: 200 });
  assert.equal(titles.size, 0);
  assert.ok(Date.now() - started < 1_500, "the fallback read stays bounded");
});

test("archive title reads cap ids and reject oversized response bodies", async t => {
  const paths = [];
  let large = false;
  const server = createServer((req, res) => {
    paths.push(req.url);
    if (large) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        status: "ok",
        result: { latest_archive_overview: `## Session Title\noversized\n${"x".repeat(4096)}` },
      }));
    } else {
      res.writeHead(404, { "content-type": "application/json" }).end("{}");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const connection = { url: `http://127.0.0.1:${server.address().port}`, apiKey: "dummy-key", account: "", user: "" };
  const ids = Array.from({ length: 12 }, (_, index) => `dsh-session-${index}`);
  await fetchWorkProofArchiveTitles(connection, ids, { requestTimeoutMs: 100, totalTimeoutMs: 500 });
  assert.equal(paths.length, 10, "the title reader has its own hard id ceiling");
  large = true;
  const titles = await fetchWorkProofArchiveTitles(connection, ids.slice(0, 1), {
    requestTimeoutMs: 100, totalTimeoutMs: 500, maxResponseBytes: 128,
  });
  assert.equal(titles.size, 0, "a large context response is rejected instead of being fully buffered as JSON");
});

test("an already-cancelled title lookup sends no request", async t => {
  let hits = 0;
  const server = createServer((req, res) => { hits += 1; res.writeHead(404).end(); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const controller = new AbortController();
  controller.abort();
  const titles = await fetchWorkProofArchiveTitles({
    url: `http://127.0.0.1:${server.address().port}`, apiKey: "", account: "", user: "",
  }, ["dsh-session-a"], { signal: controller.signal });
  assert.equal(titles.size, 0);
  assert.equal(hits, 0);
});
