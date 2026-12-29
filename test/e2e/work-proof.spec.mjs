import { createServer } from "node:http";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import { bindFixtureCwd, managerFixtureOptions } from "../fixtures/manager-env.mjs";
import { makeManagerRoutes } from "../../lib/manager-api.js";

const now = new Date(2026, 11, 26, 12);
const at = (day, minute = 0) => new Date(2026, 11, day, 10, minute).toISOString();
const id = "dsh-session-one";
const session = (sessionId, counts, lastAt = at(26)) => ({ sessionId, counts, lastAt });
const day = (day, counts, sessions, incomplete = []) => ({ day: `2026-12-${day}`, counts, sessions, incomplete, truncated: false });
const snapshot = (overrides = {}) => ({
  since: at(16), slot: "stable", health: "ok", capabilities: { capture: true, recall: true, commit: true, skip: true },
  days: [], recent: [], ...overrides,
});
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

async function fixture({ data = snapshot(), titles = {}, lang = "en" } = {}, run) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "ovm-activity-ui-")));
  const upstreamPaths = [];
  const reads = [];
  const upstream = createServer((req, res) => {
    upstreamPaths.push(new URL(req.url, "http://localhost").pathname);
    res.writeHead(503).end();
  });
  let app;
  try {
    await listen(upstream);
    await writeFile(join(directory, "ovcli.conf"), JSON.stringify({ url: `http://127.0.0.1:${upstream.address().port}`, api_key: "test-only", plugin: { peerSource: ["{cwd}"] } }));
    const routes = new Map(makeManagerRoutes(managerFixtureOptions(directory, {
      workProofNow: () => now, workProofStore: { snapshot: () => structuredClone(data) },
      workProofTitleServices: () => ({
        sessionQuery: { listSessions: async () => Object.keys(titles).map(sessionId => ({ header: { id: sessionId, version: 4 } })) },
        sessionProjections: { getProjectionsFromCache: header => ({ values: { title: titles[header.id] } }) },
      }),
    })).map(route => [route.path, route.handler]));
    const script = await readFile(new URL("../../lib/standalone.js", import.meta.url));
    app = createServer((req, res) => {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname === "/") return res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html lang="${lang}"><meta charset="utf-8"><div id="root"></div><script src="/app.js"></script></html>`);
      if (url.pathname === "/app.js") return res.writeHead(200, { "content-type": "application/javascript" }).end(script);
      if (url.pathname.endsWith("/work-proof")) reads.push([req.method, url.searchParams.get("range"), url.searchParams.get("page")]);
      else bindFixtureCwd(req, url, directory);
      const handler = routes.get(url.pathname);
      if (handler) return handler(req, res);
      res.writeHead(404).end();
    });
    await listen(app);
    await run({ url: `http://127.0.0.1:${app.address().port}`, data, reads });
    expect(upstreamPaths.filter(path => path.startsWith("/api/v1/sessions"))).toEqual([]);
  } finally {
    if (app?.listening) await close(app);
    await close(upstream);
    if ((await realpath(directory)) !== directory || !directory.startsWith(join(await realpath(tmpdir()), "ovm-activity-ui-"))) throw new Error("Unexpected cleanup target");
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const card = page => page.getByRole("region", { name: "Call statistics", exact: true });
const metric = (scope, label) => scope.getByText(label, { exact: true }).locator("+ dd");

test("local session totals, breakdowns and management outcomes stay distinct", async ({ page }) => {
  const counts = { sent: 8, queued: 3, recallHit: 2, recallCache: 1, recallError: 1, commitEnd: 2, skip: 1 };
  await fixture({ titles: { [id]: "Local activity" }, data: snapshot({
    days: [day(26, { ...counts, configSaved: 1, reloadFailed: 1 }, [session(id, counts)])],
    recent: [{ metric: "skip", reason: "readOnly", sessionId: id, count: 1, at: at(26) }],
  }) }, async ({ url, data, reads }) => {
    await page.goto(url);
    const report = card(page);
    const totals = report.locator(".ovm-workProofTotals");
    await expect(page.locator("main.ovm-shell > section.ovm-card").last()).toHaveClass(/ovm-workProofCard/);
    for (const [name, value] of [["Active sessions", 1], ["Messages sent", 8], ["Recall hits", 2], ["Plugin commits", 2]]) await expect(metric(totals, name)).toHaveText(String(value));
    const button = report.getByRole("button", { name: "Local activity" });
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(button).toHaveAttribute("aria-expanded", "true");
    const details = report.locator("tbody dl");
    for (const [name, value] of [["Messages queued", 3], ["Cache reuse", 1], ["Recall errors", 1], ["Session-end commits", 2]]) await expect(metric(details, name)).toHaveText(String(value));
    await expect(report).not.toContainText(id);
    const management = report.getByRole("group", { name: "Management operations" });
    await management.locator("summary").click();
    await expect(metric(management, "Configuration saves")).toHaveText("1");
    await expect(metric(management, "Reload failures")).toHaveText("1");
    await expect(report.getByRole("list", { name: "Recent activity" })).toContainText("Read-only");
    data.days[0].counts.sent = 9;
    data.days[0].sessions[0].counts.sent = 9;
    await report.getByRole("button", { name: "Refresh report" }).click();
    await expect(metric(totals, "Messages sent")).toHaveText("9");
    expect(reads).toEqual([["GET", "today", "1"], ["GET", "today", "1"]]);
  });
});

test("recent activity is explained, merges repeated events and reveals the remainder on demand", async ({ page }) => {
  await fixture({ titles: { [id]: "Local activity" }, data: snapshot({
    days: [day(26, { sent: 3, skip: 1 }, [session(id, { sent: 3, skip: 1 })])],
    recent: [
      { metric: "sent", count: 1, sessionId: id, at: at(26, 5) },
      { metric: "sent", count: 1, sessionId: id, at: at(26, 5) },
      { metric: "sent", count: 1, sessionId: id, at: at(26, 5) },
      { metric: "skip", count: 1, sessionId: id, stage: "prompt", reason: "readOnly", at: at(26, 5) },
      { metric: "recallHit", count: 1, sessionId: id, at: at(26, 4) },
      { metric: "recallMiss", count: 1, sessionId: id, at: at(26, 3) },
      { metric: "configSaved", count: 1, at: at(26, 2) },
      { metric: "commitEnd", count: 1, sessionId: id, at: at(26, 1) },
      { metric: "reloadOk", count: 1, at: at(26, 0) },
    ],
  }) }, async ({ url }) => {
    await page.goto(url);
    const report = card(page);
    const list = report.getByRole("list", { name: "Recent activity" });
    await expect(report.getByRole("heading", { name: "Recent activity" })).toBeVisible();
    await expect(report).toContainText("at most the last 100 activity events; this is not a complete log");
    // Three sends in the same minute and session become one row with a summed count.
    await expect(list.locator("li")).toHaveCount(6);
    await expect(list.locator("li").first()).toContainText("Messages sent: 3");
    await expect(list.locator("li").first()).toContainText("Local activity");
    // A skip with different stage/reason at the same minute stays separate.
    await expect(list.locator("li").nth(1)).toContainText("Read-only");
    const more = report.getByRole("button", { name: "Show 1 more" });
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await more.click();
    await expect(list.locator("li")).toHaveCount(7);
    await expect(list.locator("li").last()).toContainText("Successful reloads: 1");
    const fewer = report.getByRole("button", { name: "Show fewer" });
    await expect(fewer).toHaveAttribute("aria-expanded", "true");
    await fewer.click();
    await expect(list.locator("li")).toHaveCount(6);
  });
});

test("range changes reset pagination, reads stay local and missing titles never become IDs", async ({ page }) => {
  const rows = Array.from({ length: 11 }, (_, index) => session(`dsh-local-${index}`, { sent: 1 }, at(26, index)));
  await fixture({ data: snapshot({ days: [day(25, { sent: 5 }, [session(id, { sent: 5 }, at(25))]), day(26, { sent: 11 }, rows)] }) }, async ({ url, reads }) => {
    await page.goto(url);
    const report = card(page);
    const nav = report.getByRole("navigation", { name: "Call statistics pages" });
    await expect(report.getByRole("button", { name: "Untitled session" })).toHaveCount(10);
    const next = nav.getByRole("button", { name: "Next" });
    await next.focus();
    await next.press("Enter");
    await expect(nav).toContainText("Page 2 of 2");
    await expect(next).toBeDisabled();
    await expect(next).toBeFocused();
    const period = report.getByRole("button", { name: "Period: Today" });
    await expect(period).toHaveAttribute("data-value", "today");
    await period.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Today", exact: true })).toHaveAttribute("aria-current", "true");
    await menu.getByRole("menuitem", { name: "Last 7 days", exact: true }).click();
    await expect(menu).toHaveCount(0);
    await expect(report.getByRole("button", { name: "Period: Last 7 days" })).toHaveAttribute("data-value", "7d");
    await expect(nav).toContainText("Page 1 of 2");
    await expect(metric(report.locator(".ovm-workProofTotals"), "Messages sent")).toHaveText("16");
    await expect(report).not.toContainText("dsh-local-");
    expect(reads).toEqual([["GET", "today", "1"], ["GET", "today", "2"], ["GET", "7d", "1"]]);
  });
});

test("expanded session explains only its own retained skips and errors", async ({ page }) => {
  const other = "second-session";
  await fixture({ titles: { [id]: "With details", [other]: "No recent details" }, data: snapshot({
    days: [day(26, { skip: 3, toolDenied: 2, recallError: 2, reloadFailed: 1 }, [
      session(id, { skip: 2, recallError: 1, toolDenied: 2 }), session(other, { skip: 1, recallError: 1 }),
    ])],
    recent: [
      { metric: "reloadFailed", count: 1, at: at(26, 9) },
      { metric: "skip", sessionId: id, reason: "readOnly", stage: "capture", count: 1, at: at(26, 6) },
      { metric: "recallError", sessionId: id, stage: "prompt", count: 1, at: at(26, 5) },
      { metric: "skip", sessionId: id, reason: "bypass", stage: "start", count: 1, at: at(26) },
    ],
  }) }, async ({ url }) => {
    await page.goto(url);
    const report = card(page);
    await report.getByRole("button", { name: "With details" }).click();
    const detail = report.locator("tbody td[colspan]");
    await expect(metric(detail, "Tool calls blocked")).toHaveText("2");
    await expect(detail).toContainText(/Last recorded skip.*Capture.*Read-only/);
    await expect(detail).toContainText(/Last recorded error.*Recall errors.*Prompt/);
    await expect(detail).not.toContainText(/Session bypass|Reload failures/);
    await report.getByRole("button", { name: "No recent details" }).click();
    await expect(detail).not.toContainText(/Last recorded skip|Last recorded error|Read-only|Prompt/);
  });
});

test("partial history, unavailable values and confirmed zero stay distinct", async ({ page }) => {
  await fixture({ data: snapshot({ capabilities: { capture: true, recall: false, commit: true, skip: true },
    days: [day(26, { recallHit: 3 }, [session(id, { recallHit: 3 })], ["recall"])],
  }) }, async ({ url }) => {
    await page.goto(url);
    const report = card(page);
    await expect(metric(report.locator(".ovm-workProofTotals"), "Recall hits")).toHaveText("≥3");
    await expect(metric(report.locator(".ovm-workProofTotals"), "Messages sent")).toHaveText("0");
    await report.getByRole("button", { name: "Untitled session" }).click();
    await expect(metric(report.locator("tbody dl"), "Recall errors")).toHaveText("—");
    await expect(report).toContainText("Observation unavailable: recall");
  });
});

test("empty local history and storage degradation are explained in Chinese", async ({ page }) => {
  await fixture({ lang: "zh", data: snapshot({ health: "conflict" }) }, async ({ url }) => {
    await page.goto(url);
    const report = page.getByRole("region", { name: "调用统计" });
    await expect(report).toContainText("槽位冲突");
    await expect(report).toContainText("本时段没有可显示的会话活动");
    const period = report.getByRole("button", { name: "时间范围: 今天" });
    await expect(period).toHaveAttribute("data-value", "today");
    await expect(period).toHaveAccessibleName("时间范围: 今天");
    await expect(report.getByRole("combobox")).toHaveCount(0);
    await period.focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "今天", exact: true })).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("menuitem", { name: "近 7 天", exact: true })).not.toHaveAttribute("aria-current", "true");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(period).toBeFocused();
    await expect(report.getByRole("button", { name: "刷新报表" })).toBeEnabled();
  });
});

test("invalid payload is rejected without breaking settings, and refresh retries", async ({ page }) => {
  await fixture({}, async ({ url }) => {
    await page.route("**/work-proof?**", route => route.fulfill({ json: { ok: true, value: { source: "sensitive-response-must-not-render" } } }), { times: 1 });
    await page.goto(url);
    const report = card(page);
    await expect(report).toContainText("Unable to load");
    await expect(report).not.toContainText("sensitive-response");
    await report.getByRole("button", { name: "Refresh report" }).click();
    await expect(report).toContainText("No session activity to show");
    await expect(report).not.toContainText("Unable to load");
  });
});
