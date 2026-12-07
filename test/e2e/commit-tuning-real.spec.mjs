import { createServer } from "node:http";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { bindFixtureCwd, managerFixtureOptions } from "../fixtures/manager-env.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const card = page => page.getByRole("region", { name: "Capture and commit" });

/** Real routes and production standalone UI: no optimistic commit response mocks. */
async function startFixture(commitValues) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "ovm-commit-real-ui-")));
  const configPath = join(directory, "ovcli.conf");
  const original = { url: "http://127.0.0.1:8008", account: "personal", user: "alice", plugin: {
    peerSource: ["{git_remote}", "{git_root}", "{cwd}"],
    dsh: { recallPeerScope: "actor", scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000, ...commitValues },
  } };
  await writeFile(configPath, JSON.stringify(original), { mode: 0o600 });
  const script = await readFile(join(root, "lib/standalone.js"));
  const { makeManagerRoutes } = await import(join(root, "lib/manager-api.js"));
  let restarts = 0;
  const routes = new Map(makeManagerRoutes(managerFixtureOptions(directory, { ovcliPath: configPath,
    preferencesPath: join(directory, "preferences.json"), restartMemoryPlugin: async () => { restarts++; return { restarted: true, count: 1 }; },
  })).map(route => [route.path, route.handler]));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") return res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>');
    if (url.pathname === "/app.js") return res.writeHead(200, { "content-type": "application/javascript" }).end(script);
    bindFixtureCwd(req, url, directory);
    const handler = routes.get(url.pathname);
    if (handler) return handler(req, res);
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, original, configPath, restarts: () => restarts,
    close: async () => {
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
      if ((await realpath(directory)) !== directory || !directory.startsWith(join(await realpath(tmpdir()), "ovm-commit-real-ui-"))) throw new Error("Unexpected fixture cleanup target");
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** The card starts folded like every other panel; open it before touching fields. */
async function expandCard(page) {
  // The card mounts after its first GET, and its title follows the locale.
  const details = page.locator("section[aria-label='Capture and commit'] details, section[aria-label='捕获与提交'] details");
  try { await details.first().waitFor({ state: "attached", timeout: 10_000 }); } catch { return; }
  if (!(await details.first().evaluate((element) => element.open))) await details.first().locator("summary").click();
}

test("editing idle alone preserves official-coercible DSH strings and shows every semantic change", async ({ page }) => {
  const fixture = await startFixture({ commitTokenThreshold: "250000.4", commitIdleSeconds: 600, autoCommitOnCompact: "yes" });
  const puts = [];
  page.on("request", request => { if (request.method() === "PUT" && request.url().includes("/commit-tuning")) puts.push(request.postDataJSON()); });
  try {
    await page.goto(fixture.url);
    await expandCard(page);
    await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toHaveValue("250000");
    await expect(card(page).getByLabel("Commit on compaction", { exact: true })).toHaveAttribute("data-value", "true");
    await expect(card(page).getByText("Effective: 250000 · Source: plugin.dsh", { exact: true })).toBeVisible();
    await card(page).getByLabel("Idle commit delay (seconds)", { exact: true }).fill("0");
    await expect(card(page).getByText("commitIdleSeconds: 600 → 0", { exact: true })).toBeVisible();
    await expect(card(page).getByText(/^commitTokenThreshold:/)).toHaveCount(0);
    await expect(card(page).getByText(/^autoCommitOnCompact:/)).toHaveCount(0);
    await card(page).getByRole("checkbox", { name: "I understand the reload and final-commit risk" }).check();
    await card(page).getByRole("button", { name: "Save commit settings" }).click();
    await expect(card(page).getByRole("status")).toContainText("the official plugin confirmed a reload");
    expect(puts).toHaveLength(1);
    expect(puts[0].values).toEqual({ commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: true });
    const saved = JSON.parse(await readFile(fixture.configPath, "utf8"));
    expect(saved).toEqual({ ...fixture.original, plugin: { ...fixture.original.plugin, dsh: { ...fixture.original.plugin.dsh, commitIdleSeconds: 0 } } });
    expect(fixture.restarts()).toBe(1);
    await expect(card(page).getByText("Effective: 250000 · Source: plugin.dsh", { exact: true })).toBeVisible();
    await expect(card(page).getByLabel("Commit on compaction", { exact: true })).toHaveAttribute("data-value", "true");
  } finally { await fixture.close(); }
});

for (const [name, invalid] of [["null", null], ["blank", ""], ["unparseable", "invalid-value"]]) {
  test(`an existing ${name} DSH value cannot be silently removed by another field save`, async ({ page }) => {
    const fixture = await startFixture({ commitTokenThreshold: invalid, commitIdleSeconds: 600, autoCommitOnCompact: true });
    const puts = [];
    page.on("request", request => { if (request.method() === "PUT" && request.url().includes("/commit-tuning")) puts.push(request.postDataJSON()); });
    try {
      await page.goto(fixture.url);
      await expandCard(page);
      await expect(card(page).getByText(/Commit settings are unavailable/)).toBeVisible();
      await expect(card(page).getByRole("button", { name: "Save commit settings" })).toHaveCount(0);
      await expect(card(page).getByLabel("Idle commit delay (seconds)", { exact: true })).toHaveCount(0);
      expect(JSON.parse(await readFile(fixture.configPath, "utf8"))).toEqual(fixture.original);
      expect(puts).toEqual([]);
      expect(fixture.restarts()).toBe(0);
    } finally { await fixture.close(); }
  });
}
