import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { bindFixtureCwd, managerFixtureOptions } from "../fixtures/manager-env.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const card = (page) => page.getByRole("region", { name: "Call statistics" });
const stamp = "2026-12-24T00:00:00.000Z";

async function startFixture({ ledger, sessions = [], details = {}, keyAccepted = true, ovcli = true, recallAvailable = true } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "ovm-work-proof-ui-")));
  const ovServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const reply = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (!keyAccepted || req.headers.authorization !== "Bearer ui-dummy-key") {
      return reply(401, { status: "error", error: { message: "Invalid API Key" } });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/sessions") return reply(200, { status: "ok", result: sessions });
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
  const configPath = join(directory, "ovcli.conf");
  if (ovcli) {
    await writeFile(configPath, JSON.stringify({
      url: `http://127.0.0.1:${ovServer.address().port}`, api_key: "ui-dummy-key", account: "personal", user: "alice",
      plugin: { peerSource: ["{git_remote}", "{git_root}", "{cwd}"] },
    }), { mode: 0o600 });
  }
  const ledgerPath = join(directory, "dsh", "plugin-data", "dsh-openviking-manager", "work-proof.json");
  if (ledger !== undefined) {
    await mkdir(dirname(ledgerPath), { recursive: true });
    await writeFile(ledgerPath, JSON.stringify(ledger), { mode: 0o600 });
  }
  const script = await readFile(join(root, "lib", "standalone.js"));
  const { makeManagerRoutes } = await import(join(root, "lib", "manager-api.js"));
  const routes = new Map(makeManagerRoutes(managerFixtureOptions(directory, { ovcliPath: configPath, workProofTimeoutMs: 1500, workProofRecallAvailable: recallAvailable }))
    .map((route) => [route.path, route.handler]));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") return res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>');
    if (url.pathname === "/app.js") return res.writeHead(200, { "content-type": "application/javascript" }).end(script);
    bindFixtureCwd(req, url, directory);
    const handler = routes.get(url.pathname);
    if (handler) return handler(req, res);
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    details,
    close: async () => {
      server.closeAllConnections();
      ovServer.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve) => ovServer.close(resolve));
      if ((await realpath(directory)) !== directory || !directory.startsWith(join(await realpath(tmpdir()), "ovm-work-proof-ui-"))) {
        throw new Error("Unexpected fixture cleanup target");
      }
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

const sessionIdA = "dsh-session-11111111-2222-3333-4444-555555555555";
const sessionIdB = "dsh-session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

test("call statistics shows per-session counts, totals and refreshes from real routes", async ({ page }) => {
  const fixture = await startFixture({
    ledger: {
      version: 1, since: "2026-12-24T00:00:00.000Z",
      sessions: [
        { sessionId: sessionIdA, firstSeenAt: stamp, lastActivityAt: "2026-12-24T06:00:00.000Z", recallHits: 2, recallMisses: 1, recallErrors: 0 },
        { sessionId: sessionIdB, firstSeenAt: stamp, lastActivityAt: "2026-12-24T07:10:00.000Z", recallHits: 0, recallMisses: 0, recallErrors: 2 },
      ],
    },
    sessions: [
      { session_id: sessionIdA, mod_time: "2026-12-24T08:00:00Z" },
      { session_id: sessionIdB, mod_time: "2026-12-24T07:00:00Z" },
      { session_id: "dsh-session-empty-row", mod_time: "2026-12-24T09:00:00Z" },
    ],
    details: {
      [sessionIdA]: { total_message_count: 10, commit_count: 2, last_message_at: "2026-12-24T08:00:00Z" },
      [sessionIdB]: { total_message_count: 3, commit_count: 0, last_message_at: "2026-12-24T07:30:00Z" },
      "dsh-session-empty-row": { total_message_count: 0, commit_count: 0, last_message_at: "2026-12-24T09:00:00Z" },
    },
  });
  try {
    await page.goto(fixture.url);
    const report = card(page);
    await expect(report.getByRole("heading", { name: "Call statistics" })).toBeVisible();
    await expect(report.locator("tbody tr")).toHaveCount(2);
    const tile = (label) => report.locator("dl > div").filter({ hasText: label }).locator("dd");
    await expect(tile("Messages captured")).toHaveText("13");
    await expect(tile("Automatic commits")).toHaveText("2");
    await expect(tile("Recalls")).toHaveText("2");
    await expect(tile("Sessions with activity")).toHaveText("2");

    const rowA = report.locator("tbody tr").filter({ hasText: "session-11111111-22…55555555" });
    await expect(rowA.locator("td").nth(0)).toHaveText("10");
    await expect(rowA.locator("td").nth(1)).toHaveText("2");
    await expect(rowA.locator("td").nth(2)).toContainText("2");
    await expect(rowA.locator("td").nth(2)).toContainText("no match 1");
    await expect(rowA.locator("code")).toHaveAttribute("title", sessionIdA);
    const rowB = report.locator("tbody tr").filter({ hasText: "session-aaaaaaaa-bb…eeeeeeee" });
    await expect(rowB.locator("td").nth(0)).toHaveText("3");
    await expect(rowB.locator("td").nth(1)).toHaveText("0");
    await expect(rowB.locator("td").nth(2)).toContainText("failed 2");
    await expect(report.getByText("Recall counting started at")).toBeVisible();
    await expect(report.getByText("Captured messages and automatic commits are cumulative server session values")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Connect your memory workspace" })).toBeVisible();

    // The report is a live snapshot: a refresh re-reads the server and ledger.
    fixture.details[sessionIdA].total_message_count = 25;
    await report.getByRole("button", { name: "Refresh report" }).click();
    await expect(report.locator("tbody tr").filter({ hasText: "session-11111111-22…55555555" }).locator("td").nth(0)).toHaveText("25");
    await expect(tile("Messages captured")).toHaveText("28");
  } finally {
    await fixture.close();
  }
});

test("a server error still shows local recall counts and explains the gap", async ({ page }) => {
  const fixture = await startFixture({
    keyAccepted: false,
    ledger: {
      version: 1, since: "2026-12-24T00:00:00.000Z",
      sessions: [{ sessionId: sessionIdA, firstSeenAt: stamp, lastActivityAt: stamp, recallHits: 4, recallMisses: 0, recallErrors: 0 }],
    },
  });
  try {
    await page.goto(fixture.url);
    const report = card(page);
    await expect(report.locator(".ovm-workProofWarning")).toContainText("Unable to read session statistics from the server (http-401)");
    await expect(report.locator("tbody tr")).toHaveCount(1);
    await expect(report.locator("tbody tr").locator("td").nth(0)).toHaveText("—");
    await expect(report.locator("tbody tr").locator("td").nth(1)).toHaveText("—");
    await expect(report.locator("tbody tr").locator("td").nth(2)).toHaveText("4");
    await expect(report.locator("dl > div").filter({ hasText: "Recalls" }).locator("dd")).toHaveText("4");
    await expect(report.locator("dl > div").filter({ hasText: "Messages captured" }).locator("dd")).toHaveText("—");
    await expect(page.getByRole("heading", { name: "Connect your memory workspace" })).toBeVisible();
  } finally {
    await fixture.close();
  }
});

test("an empty report explains itself instead of showing a blank table", async ({ page }) => {
  const fixture = await startFixture({});
  try {
    await page.goto(fixture.url);
    const report = card(page);
    await expect(report.getByText("No data yet.")).toBeVisible();
    await expect(report.locator("table")).toHaveCount(0);
    await expect(report.getByRole("button", { name: "Refresh report" })).toBeEnabled();
  } finally {
    await fixture.close();
  }
});

test("a missing recall observer is called out without hiding the server counts", async ({ page }) => {
  const fixture = await startFixture({
    recallAvailable: false,
    sessions: [{ session_id: sessionIdA, mod_time: "2026-12-24T08:00:00Z" }],
    details: { [sessionIdA]: { total_message_count: 9, commit_count: 3, last_message_at: "2026-12-24T08:00:00Z" } },
  });
  try {
    await page.goto(fixture.url);
    const report = card(page);
    await expect(report.locator(".ovm-workProofWarning")).toContainText("no longer exposes the recall observer");
    await expect(report.locator("tbody tr").locator("td").nth(0)).toHaveText("9");
    await expect(report.locator("tbody tr").locator("td").nth(2)).toHaveText("0");
    await expect(report.locator("dl > div").filter({ hasText: "Messages captured" }).locator("dd")).toHaveText("9");
  } finally {
    await fixture.close();
  }
});
