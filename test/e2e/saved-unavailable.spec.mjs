import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { bindFixtureCwd, managerFixtureOptions } from "../fixtures/manager-env.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const officialPackageDir = dirname(createRequire(import.meta.url).resolve("@openviking/dsh-memory-plugin/package.json"));
function latch() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

/** The real route observes a host getter becoming unavailable during its actual
 * restart operation. HTTP responses and filesystem saves are not mocked. */
async function fixture(kind = "manual") {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "ovm-saved-unavailable-")));
  const ovcliPath = join(directory, "ovcli.conf");
  const original = { url: "http://127.0.0.1:8008", plugin: { peerSource: ["{git_remote}", "{git_root}", "{cwd}"], dsh: {
    recallPeerScope: "actor", scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000,
    recallLimit: 10, peerId: "initial-peer", commitTokenThreshold: 200000, commitIdleSeconds: 600, autoCommitOnCompact: true,
  } } };
  await writeFile(ovcliPath, JSON.stringify(original), { mode: 0o600 });
  const script = await readFile(join(root, "lib/standalone.js"));
  const { makeManagerRoutes } = await import(join(root, "lib/manager-api.js"));
  let available = kind !== "missing", restarts = 0;
  const arrived = latch(), release = latch();
  const routes = new Map(makeManagerRoutes(managerFixtureOptions(directory, { ovcliPath,
    preferencesPath: join(directory, "preferences.json"), commitContext: () => available ? { input: {}, officialPackageDir, cwd: directory } : undefined,
    workspacePaths: () => [directory],
    restartTimeoutMs: kind === "timeout" ? 25 : 2000,
    restartMemoryPlugin: async () => {
      restarts++; available = false; arrived.resolve();
      if (kind === "partial") return { restarted: false, count: 1, reason: "restart-failed" };
      await release.promise;
      available = true;
      return { restarted: true, count: 1 };
    },
  })).map(route => [route.path, route.handler]));
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") return res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>');
    if (url.pathname === "/app.js") return res.writeHead(200, { "content-type": "application/javascript" }).end(script);
    requests.push({ method: req.method, path: url.pathname });
    bindFixtureCwd(req, url, directory);
    const handler = routes.get(url.pathname);
    if (handler) return handler(req, res);
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  let manual;
  return { url, directory, original, ovcliPath, requests, restarts: () => restarts,
    startManual: async () => {
      manual = fetch(`${url}/plugins/dsh-openviking-manager/api/recall-scope/restart`, { method: "POST" });
      await Promise.race([arrived.promise, manual.then(() => { throw new Error("Manual restart ended before the host became unavailable"); })]);
    },
    restore: async () => { available = true; release.resolve(); if (manual) await manual; },
    close: async () => {
      available = true; release.resolve(); if (manual) await manual;
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
      if ((await realpath(directory)) !== directory || !directory.startsWith(join(await realpath(tmpdir()), "ovm-saved-unavailable-"))) throw new Error("Unexpected saved fixture cleanup target");
      await rm(directory, { recursive: true, force: true });
    },
  };
}

for (const [setting, title, field, newValue, key, reread] of [
  ["scope", "Project memory isolation", "shared across projects", "all", "recallPeerScope", "Reread saved isolation settings"],
  ["tuning", "Recall tuning", "Maximum injected items", "17", "recallLimit", "Reread saved recall settings"],
  ["peer", "Project peer id (advanced)", "Project peer id (advanced)", "saved-peer", "peerId", "Reread saved peer settings"],
  ["source", "Memory isolation rule", "Repository only (official default)", "git", "peerSource", "Reread saved peer-source rule"],
]) test(`${setting} save during a real inactive-host window reports persistence without a broken view or duplicate write`, async ({ page }) => {
  const f = await fixture();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(f.url);
    const region = page.getByRole("region", { name: title, exact: true });
    if (setting === "tuning") {
      await region.locator("summary").click();
      await region.getByLabel(field, { exact: true }).fill(newValue);
      // Both tuning cards gate the save on acknowledging the reload risk.
      await region.getByRole("checkbox", { name: "I understand the reload and final-commit risk" }).check();
    } else if (setting === "peer") {
      await region.locator("summary").click();
      await region.getByRole("textbox", { name: field, exact: true }).fill(newValue);
    } else if (setting === "source") await expect(region.getByRole("button", { name: "Peer source", exact: true })).toBeEnabled();
    else await expect(region.getByRole("tab", { name: field })).toBeEnabled();
    await f.startManual();
    const path = `/plugins/dsh-openviking-manager/api/${setting === "scope" ? "recall-scope" : setting === "tuning" ? "recall-tuning" : setting === "peer" ? "recall-peer" : "peer-source"}`;
    const response = page.waitForResponse(value => value.request().method() === "PUT" && new URL(value.url()).pathname === path);
    if (setting === "scope") await region.getByRole("tab", { name: field }).click();
    else if (setting === "source") { await region.getByRole("button", { name: "Peer source", exact: true }).click(); await region.getByRole("menuitem", { name: field, exact: true }).click(); }
    else await region.getByRole("button", { name: setting === "tuning" ? "Save recall tuning" : "Save peer id" }).click();
    const saved = await response;
    expect(saved.status()).toBe(200);
    expect(await saved.json()).toMatchObject({ ok: true, saved: true, value: { kind: "unavailable", runtimeState: "unknown", restartPending: true } });
    await expect(page.getByText(/Configuration saved, but its current view could not be confirmed/)).toBeVisible();
    await expect(region).toHaveCount(0);
    expect(JSON.parse(await readFile(f.ovcliPath, "utf8")).plugin.dsh[key]).toBe(setting === "tuning" ? 17 : newValue);
    expect(errors).toEqual([]);
    expect(f.requests.filter(request => request.method === "PUT" && request.path === path)).toHaveLength(1);
    expect(f.requests.filter(request => request.method === "POST" && request.path.endsWith("/restart"))).toHaveLength(1);
    await page.getByRole("button", { name: reread, exact: true }).click();
    await expect(page.getByText(/The saved configuration still cannot be read/)).toBeVisible();
    await expect(region).toHaveCount(0);
    expect(f.requests.filter(request => request.method === "PUT" && request.path === path)).toHaveLength(1);
    expect(f.requests.filter(request => request.method === "POST" && request.path.endsWith("/restart"))).toHaveLength(1);
    await f.restore();
    await page.getByRole("button", { name: reread, exact: true }).click();
    await expect(region).toBeVisible();
    if (setting === "scope") await expect(region.getByRole("tab", { name: field })).toHaveAttribute("aria-selected", "true");
    else if (setting === "source") await expect(region.getByRole("button", { name: "Peer source", exact: true })).toContainText("Repository only");
    else {
      await region.locator("summary").click();
      await expect(region.getByLabel(field, { exact: true })).toHaveValue(newValue);
    }
    expect(f.requests.filter(request => request.method === "PUT" && request.path === path)).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

for (const kind of ["timeout", "partial"]) test(`commit save with a real ${kind} reload and unavailable host retains the draft and reports persistence separately`, async ({ page }) => {
  const f = await fixture(kind);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(f.url);
    await expandCard(page);
    const region = page.getByRole("region", { name: "Capture and commit", exact: true });
    await region.getByRole("button", { name: "Use suggested values" }).click();
    await region.getByRole("checkbox", { name: "I understand the reload and final-commit risk" }).check();
    const response = page.waitForResponse(value => value.request().method() === "PUT" && new URL(value.url()).pathname.endsWith("/commit-tuning"));
    await region.getByRole("button", { name: "Save commit settings" }).click();
    const saved = await response;
    expect(saved.status()).toBe(200);
    const body = await saved.json();
    expect(body).toMatchObject({ ok: true, value: { kind: "unavailable", runtimeState: "unknown", restartPending: true, save: { changed: true }, restart: { restarted: false } } });
    expect(body.value.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(body.value.save.revision).toBe(body.value.revision);
    if (kind === "partial") expect(body.value.restart.count).toBe(1);
    await expect(region.getByRole("status")).toContainText("Saved, but reload was not confirmed");
    await expect(region.getByRole("button", { name: "Save commit settings" })).toHaveCount(0);
    expect(JSON.parse(await readFile(f.ovcliPath, "utf8")).plugin.dsh).toMatchObject({ commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false });
    expect(f.restarts()).toBe(1);
    expect(f.requests.filter(request => request.method === "PUT" && request.path.endsWith("/commit-tuning"))).toHaveLength(1);
    expect(errors).toEqual([]);
    await f.restore();
    await region.getByRole("button", { name: "Reread commit settings" }).click();
    await expect(region.getByLabel("Commit token threshold", { exact: true })).toHaveValue("250000");
    await expect(region.getByLabel("Idle commit delay (seconds)", { exact: true })).toHaveValue("0");
    await expect(region.getByRole("checkbox", { name: "I understand the reload and final-commit risk" })).not.toBeChecked();
    expect(f.requests.filter(request => request.method === "PUT" && request.path.endsWith("/commit-tuning"))).toHaveLength(1);
  } finally { await f.close(); }
});

async function expandCard(page) {
  // The card mounts after its first GET, and its title follows the locale.
  const details = page.locator("section[aria-label='Capture and commit'] details, section[aria-label='捕获与提交'] details");
  try { await details.first().waitFor({ state: "attached", timeout: 10_000 }); } catch { return; }
  if (!(await details.first().evaluate((element) => element.open))) await details.first().locator("summary").click();
}

test("a workspace from a real missing-host getter is unconfirmed, not isolated or user-level", async ({ page }) => {
  const f = await fixture("missing");
  try {
    const response = await fetch(`${f.url}/plugins/dsh-openviking-manager/api/workspaces?cwd=${encodeURIComponent(f.directory)}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.value.workspaces[0]).toMatchObject({ available: false, peer: "", userLevelSpace: false, sharedWith: [] });
    await page.goto(f.url);
    const region = page.getByRole("region", { name: "Workspace status", exact: true });
    await region.locator("summary").click();
    const row = region.locator(".ovm-workspaces > li");
    await expect(row.locator(".ovm-tag")).toHaveText("Unconfirmed");
    await expect(row.locator(".ovm-tag")).toHaveAccessibleName(/Workspace could not be resolved/);
    await expect(row).not.toContainText("User-level space");
    await expect(row).not.toContainText("Isolated");
    const filter = region.getByRole("button", { name: "Filter workspaces by status" });
    await filter.click();
    await region.getByRole("menuitem", { name: "Isolated", exact: true }).click();
    await expect(row).toHaveCount(0);
    await filter.click();
    await region.getByRole("menuitem", { name: "Unconfirmed", exact: true }).click();
    await expect(row.locator(".ovm-tag")).toHaveText("Unconfirmed");
    expect(f.requests.filter(request => request.method === "PUT")).toEqual([]);
  } finally { await f.close(); }
});

test("a malformed workspace availability flag cannot confirm isolation", async ({ page }) => {
  const f = await fixture("missing");
  await page.route("**/api/workspaces", async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.value.workspaces[0].available = "false";
    await route.fulfill({ json: body });
  });
  try {
    await page.goto(f.url);
    const region = page.getByRole("region", { name: "Workspace status", exact: true });
    await region.locator("summary").click();
    await expect(region.locator(".ovm-tag")).toHaveText("Unconfirmed");
    expect(f.requests.filter(request => request.method === "PUT")).toEqual([]);
  } finally { await f.close(); }
});
