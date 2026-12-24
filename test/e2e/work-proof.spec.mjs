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

async function startFixture({
  ledger, sessions = [], details = {}, titles = {}, archiveTitles = {},
  keyAccepted = true, ovcli = true, recallAvailable = true,
} = {}) {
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
    const contextMatch = /^\/api\/v1\/sessions\/([^/]+)\/context$/.exec(url.pathname);
    if (req.method === "GET" && contextMatch) {
      const archivedTitle = archiveTitles[decodeURIComponent(contextMatch[1])];
      if (archivedTitle === undefined) return reply(404, { status: "error", error: { message: "no archive" } });
      return reply(200, {
        status: "ok",
        result: { latest_archive_overview: `# Working Memory\n\n## Session Title\n${archivedTitle}\n\n## Current State\nWorking.` },
      });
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
  const routes = new Map(makeManagerRoutes(managerFixtureOptions(directory, {
    ovcliPath: configPath, workProofTimeoutMs: 1500, workProofRecallAvailable: recallAvailable,
    workProofTitleServices: () => ({
      sessionQuery: {
        listSessions: async () => Object.keys(titles).map((sessionId) => ({ header: { id: sessionId.replace(/^dsh-/, ""), version: 4 } })),
      },
      sessionProjections: {
        getProjectionsFromCache(header) {
          const title = titles[`dsh-${header.id}`] ?? titles[header.id];
          return title === undefined ? undefined : { values: { title } };
        },
      },
    }),
  }))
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
    titles: { [sessionIdA]: "排查统计报表" },
  });
  try {
    await page.goto(fixture.url);
    const report = card(page);
    await expect(report.getByRole("heading", { name: "Call statistics" })).toBeVisible();
    await expect(page.locator("main.ovm-shell > section.ovm-card").last()).toHaveClass(/ovm-workProofCard/);
    await expect(report.locator("tbody tr")).toHaveCount(2);
    const tile = (label) => report.locator("dl > div").filter({ hasText: label }).locator("dd");
    await expect(tile("Messages captured")).toHaveText("13");
    await expect(tile("Automatic commits")).toHaveText("2");
    await expect(tile("Recalls")).toHaveText("2");
    await expect(tile("Sessions with activity")).toHaveText("2");

    const rowA = report.locator("tbody tr").filter({ hasText: "排查统计报表" });
    await expect(rowA.locator("td").nth(0)).toHaveText("10");
    await expect(rowA.locator("td").nth(1)).toHaveText("2");
    await expect(rowA.locator("td").nth(2)).toContainText("2");
    await expect(rowA.locator("td").nth(2)).toContainText("no match 1");
    await expect(rowA).not.toContainText(sessionIdA);
    const rowB = report.locator("tbody tr").filter({ hasText: "Untitled session" });
    await expect(rowB.locator("td").nth(0)).toHaveText("3");
    await expect(rowB.locator("td").nth(1)).toHaveText("0");
    await expect(rowB.locator("td").nth(2)).toContainText("failed 2");
    await expect(report.locator("tbody code")).toHaveCount(0);
    await expect(report.locator("tbody")).not.toContainText("session-");
    await expect(report.getByText("Recall counting started at")).toBeVisible();
    await expect(report.getByText("Captured messages and automatic commits are cumulative server session values")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Connect your memory workspace" })).toBeVisible();

    // The report is a live snapshot: a refresh re-reads the server and ledger.
    fixture.details[sessionIdA].total_message_count = 25;
    await report.getByRole("button", { name: "Refresh report" }).click();
    await expect(report.locator("tbody tr").filter({ hasText: "排查统计报表" }).locator("td").nth(0)).toHaveText("25");
    await expect(tile("Messages captured")).toHaveText("28");
  } finally {
    await fixture.close();
  }
});

test("a server error still shows local recall counts and explains the gap", async ({ page }) => {
  const fixture = await startFixture({
    keyAccepted: false,
    titles: { [sessionIdA]: "只有本地召回的会话" },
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
    await expect(report.locator("tbody tr")).toContainText("只有本地召回的会话");
    await expect(report.locator("tbody")).not.toContainText(sessionIdA);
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
    await expect(report.locator(".ovm-workProofWarning")).toContainText("Recall observation is not confirmed on the running official plugin");
    await expect(report.locator("tbody tr").locator("td").nth(0)).toHaveText("9");
    await expect(report.locator("tbody tr").locator("td").nth(2)).toHaveText("0");
    await expect(report.locator("dl > div").filter({ hasText: "Messages captured" }).locator("dd")).toHaveText("9");
  } finally {
    await fixture.close();
  }
});

test("archive titles name sessions without a local DSH title and untitled rows never show ids", async ({ page }) => {
  const archivedId = "dsh-session-archived-11111111-2222-3333-4444-555555555555";
  const untitledId = "dsh-session-untitled-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const fixture = await startFixture({
    sessions: [
      { session_id: archivedId, mod_time: "2026-12-24T08:00:00Z" },
      { session_id: untitledId, mod_time: "2026-12-24T07:00:00Z" },
    ],
    details: {
      [archivedId]: { total_message_count: 5, commit_count: 1, last_message_at: "2026-12-24T08:00:00Z" },
      [untitledId]: { total_message_count: 2, commit_count: 0, last_message_at: "2026-12-24T07:00:00Z" },
    },
    archiveTitles: { [archivedId]: "来自归档的会话名" },
  });
  try {
    await page.goto(fixture.url);
    const report = card(page);
    await expect(report.locator("tbody tr").filter({ hasText: "来自归档的会话名" }).locator("td").nth(0)).toHaveText("5");
    await expect(report.locator("tbody tr").filter({ hasText: "Untitled session" }).locator("td").nth(0)).toHaveText("2");
    await expect(report.locator("tbody")).not.toContainText("archived-11111111");
    await expect(report.locator("tbody")).not.toContainText("untitled-aaaaaaaa");
  } finally {
    await fixture.close();
  }
});

test("call statistics shows ten sessions per page and pages through them", async ({ page }) => {
  const sessions = [];
  const details = {};
  const titles = {};
  for (let index = 0; index < 23; index += 1) {
    const sessionId = `dsh-session-page-${String(index + 1).padStart(2, "0")}`;
    const time = `2026-12-24T08:${String(59 - index).padStart(2, "0")}:00Z`;
    sessions.push({ session_id: sessionId, mod_time: time });
    details[sessionId] = { total_message_count: index + 1, commit_count: 0, last_message_at: time };
    titles[sessionId] = `会话 ${index + 1}`;
  }
  const fixture = await startFixture({ sessions, details, titles });
  try {
    await page.goto(fixture.url);
    const report = card(page);
    const nav = report.getByRole("navigation", { name: "Call statistics pages" });
    await expect(report.locator("tbody tr")).toHaveCount(10);
    await expect(report.locator("tbody tr").first()).toContainText("会话 1");
    await expect(report.locator("tbody tr").last()).toContainText("会话 10");
    await expect(nav).toContainText("Page 1 of 3 · 10 per page");
    await expect(nav.getByRole("button", { name: "Previous" })).toBeDisabled();
    await expect(nav.getByRole("button", { name: "Next" })).toBeEnabled();
    await expect(report.locator("tbody")).not.toContainText("session-page");
    const next = nav.getByRole("button", { name: "Next" });
    const previous = nav.getByRole("button", { name: "Previous" });
    const compact = await next.evaluate((element) => {
      const style = getComputedStyle(element);
      return { height: element.getBoundingClientRect().height, fontSize: style.fontSize, borderColor: style.borderColor };
    });
    expect(compact.height).toBeLessThanOrEqual(26.5);
    expect(compact.fontSize).toBe("12px");
    expect(compact.borderColor).not.toBe("rgb(31, 64, 56)");

    await next.click();
    await expect(report.locator("tbody tr")).toHaveCount(10);
    await expect(report.locator("tbody tr").first()).toContainText("会话 11");
    await expect(report.locator("tbody tr").last()).toContainText("会话 20");
    await expect(nav).toContainText("Page 2 of 3 · 10 per page");
    await expect(previous).toBeEnabled();

    await next.click();
    await expect(report.locator("tbody tr")).toHaveCount(3);
    await expect(report.locator("tbody tr").first()).toContainText("会话 21");
    await expect(report.locator("tbody tr").last()).toContainText("会话 23");
    await expect(nav).toContainText("Page 3 of 3 · 10 per page");
    await expect(next).toBeDisabled();

    await previous.click();
    await expect(report.locator("tbody tr").first()).toContainText("会话 11");
    await expect(nav).toContainText("Page 2 of 3 · 10 per page");
  } finally {
    await fixture.close();
  }
});
