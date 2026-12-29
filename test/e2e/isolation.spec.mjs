import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { bindFixtureCwd, managerFixtureOptions } from "../fixtures/manager-env.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

async function startIsolationFixture({ restartMemoryPlugin, initialConfig } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ov-isolation-e2e-"));
  const configPath = join(directory, "ovcli.conf");
  const base = { url: "http://127.0.0.1:8008", api_key: "keep-this-secret", account: "personal", user: "alice" };
  await writeFile(configPath, JSON.stringify({ ...base, ...initialConfig }), { encoding: "utf8", mode: 0o600 });
  const script = await readFile(join(root, "lib", "standalone.js"));
  const api = await import(join(root, "lib", "manager-api.js"));
  const options = { ovcliPath: configPath, preferencesPath: join(directory, "preferences.json") };
  if (restartMemoryPlugin) options.restartMemoryPlugin = restartMemoryPlugin;
  const routes = new Map(api.makeManagerRoutes(managerFixtureOptions(directory, options)).map((route) => [route.path, route.handler]));
  let restartRequests = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.endsWith("/recall-scope/restart") && req.method === "POST") restartRequests++;
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>');
      return;
    }
    if (url.pathname === "/app.js") {
      res.writeHead(200, { "content-type": "application/javascript" });
      res.end(script);
      return;
    }
    bindFixtureCwd(req, url, directory);
    const handler = routes.get(url.pathname);
    if (handler) return handler(req, res);
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    configPath,
    restartRequests: () => restartRequests,
    // Destroy idle keep-alive sockets before awaiting close so teardown never
    // waits out the browser connection's idle timeout.
    close: () => new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeIdleConnections?.();
      // A socket that is still finishing a request (or that the browser reuses
      // right after the idle sweep) keeps close() pending until it goes idle;
      // force it after a grace period so teardown can never eat the budget.
      setTimeout(() => server.closeAllConnections?.(), 500).unref();
    }),
  };
}

test("isolation is on by default, written on first load, and reloaded automatically", async ({ page }) => {
  let restarts = 0;
  const fixture = await startIsolationFixture({
    restartMemoryPlugin: async () => { restarts += 1; return { restarted: true, count: 1 }; },
  });
  try {
    await page.goto(fixture.url);
    const control = page.getByRole("tablist", { name: "Memory recall scope" });
    const isolated = control.getByRole("tab", { name: "isolated by project" });
    const shared = control.getByRole("tab", { name: "shared across projects" });
    await expect(control).toBeVisible();
    // The card warns up front that saving triggers an automatic reload.
    await expect(page.getByText("Saving reloads the official memory plugin automatically")).toBeVisible();

    // First load finds no key (official default `all`), so the product default
    // pins `actor` once and reloads — the switch ends up on.
    await expect(isolated).toHaveAttribute("aria-selected", "true");

    // The segmented control wires each tab to `<id>-<value>-panel`; both panels
    // must exist and only the selected one may be exposed.
    const panelFor = async (tab) => page.locator(`#${await tab.getAttribute("aria-controls") ?? "missing"}`);
    await expect(await panelFor(isolated)).toBeVisible();
    await expect(await panelFor(shared)).toBeHidden();
    await expect(await panelFor(isolated)).toHaveText(/only returns memories from the current project/);
    await expect.poll(() => restarts).toBe(1);
    await expect(page.getByRole("status")).toContainText("The official memory plugin reloaded. The new setting is active.");
    const storedAfterInit = JSON.parse(await readFile(fixture.configPath, "utf8"));
    expect(storedAfterInit.plugin.dsh.recallPeerScope).toBe("actor");
    expect(storedAfterInit.api_key).toBe("keep-this-secret");
    await expect(page.getByRole("button", { name: "Restart official memory plugin" })).toHaveCount(0);

    // Turning isolation off writes the key away and reloads again; the panels
    // swap with it.
    await shared.click();
    await expect(await panelFor(shared)).toBeVisible();
    await expect(await panelFor(isolated)).toBeHidden();
    await expect.poll(() => restarts).toBe(2);
    await expect(page.getByRole("status")).toContainText("The official memory plugin reloaded. The new setting is active.");
    const storedAfterDisable = JSON.parse(await readFile(fixture.configPath, "utf8"));
    expect(storedAfterDisable.plugin.dsh.recallPeerScope).toBe("all");
    await expect(page.getByRole("button", { name: "Restart official memory plugin" })).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});

test("a failed reload leaves loading unconfirmed, so another save still requests application", async ({ page }) => {
  const fixture = await startIsolationFixture();
  try {
    await page.goto(fixture.url);
    const control = page.getByRole("tablist", { name: "Memory recall scope" });
    const isolated = control.getByRole("tab", { name: "isolated by project" });
    const shared = control.getByRole("tab", { name: "shared across projects" });
    // First-load initialization wrote `actor`, but no plugin can reload here:
    // the outcome is a status line — no banner, no manual reload button.
    await expect(isolated).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("status")).toContainText("Restart the DSH instance manually");
    await expect.poll(() => fixture.restartRequests()).toBe(1);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Restart official memory plugin" })).toHaveCount(0);
    const storedAfterInit = JSON.parse(await readFile(fixture.configPath, "utf8"));
    expect(storedAfterInit.plugin.dsh.recallPeerScope).toBe("actor");
    expect(storedAfterInit.api_key).toBe("keep-this-secret");

    // There is no mounted instance or successful acknowledgement. Writing the
    // official default does not prove it is loaded, so application is requested
    // again rather than inventing an initial `all` runtime snapshot.
    const restartResponse = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/recall-scope/restart"));
    await shared.click();
    const reload = await restartResponse;
    expect((await reload.json()).value).toMatchObject({ restarted: false, reason: "plugin-unavailable" });
    await expect.poll(() => fixture.restartRequests()).toBe(2);
    await expect(page.getByRole("status")).toContainText("Restart the DSH instance manually");
    await expect(page.getByRole("alert")).toHaveCount(0);
    const storedAfterDisable = JSON.parse(await readFile(fixture.configPath, "utf8"));
    expect(storedAfterDisable.plugin.dsh.recallPeerScope).toBe("all");
    const reread = await fetch(`${fixture.url}/plugins/dsh-openviking-manager/api/recall-scope`);
    expect(reread.status).toBe(200);
    expect((await reread.json()).value).toMatchObject({ scope: "all", runtimeState: "unknown", restartPending: true });
  } finally {
    await fixture.close();
  }
});

test("renders the isolation section in Simplified Chinese", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "language", { configurable: true, value: "zh-CN" });
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["zh-CN", "zh"] });
  });
  const fixture = await startIsolationFixture({
    restartMemoryPlugin: async () => ({ restarted: true, count: 1 }),
  });
  try {
    await page.goto(fixture.url);
    // Exact: "记忆隔离" also appears inside the rule card's title now, and a
    // substring match made this assertion depend on whether that card had
    // rendered yet.
    await expect(page.getByRole("heading", { name: "项目记忆隔离", exact: true })).toBeVisible();
    const control = page.getByRole("tablist", { name: "记忆召回范围" });
    const isolated = control.getByRole("tab", { name: "按项目隔离" });
    // The two modes name what they do, not "on" and "off".
    await expect(control.getByRole("tab", { name: "所有项目共享" })).toBeVisible();
    await expect(page.getByText("保存后会自动重新加载官方记忆插件")).toBeVisible();
    await expect(isolated).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("status")).toContainText("官方记忆插件已重新加载，新设置已生效。");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "重启官方记忆插件" })).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});
