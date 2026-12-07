import { createServer } from "node:http";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { bindFixtureCwd, managerFixtureOptions } from "../fixtures/manager-env.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
async function fixture(page, sources) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "ovm-source-ui-")));
  const ovcliPath = join(directory, "ovcli.conf");
  await writeFile(ovcliPath, JSON.stringify({ url: "http://127.0.0.1:8008", plugin: { peerSource: ["{git_remote}", "{git_root}", "{cwd}"], dsh: { recallPeerScope: "actor", scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000 } } }));
  const script = await readFile(join(root, "lib/standalone.js"));
  const { makeManagerRoutes } = await import(join(root, "lib/manager-api.js"));
  const routes = new Map(makeManagerRoutes(managerFixtureOptions(directory, { ovcliPath })).map(route => [route.path, route.handler]));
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
  const writes = [];
  const knob = (value, extra = {}) => ({ value, default: value, configured: true, source: "plugin.dsh", envOverride: "", workspaceLayer: "", envVar: "", pinned: false, ...extra });
  const answers = {
    "recall-scope": { scope: "actor", source: sources.scope, envOverride: "", workspaceLayer: "", sharedScope: "", restartPending: false },
    "recall-tuning": { scoreThreshold: knob(0.75, { source: sources.tuning }), recallLimit: knob(10), recallQueryExpansion: knob("off"), recallExcludeUris: knob([]), recallEventsDecayProtection: knob("30d"), timeoutMs: knob(15000), recallContextTimeoutMs: knob(0), restartPending: false, initPatch: {} },
    "recall-peer": { peerId: "external-project", source: sources.peer, envOverride: "", ovcliOverride: "", sharedPeerId: "", restartPending: false, project: {} },
  };
  await page.route("**/api/recall-*", route => {
    const key = new URL(route.request().url()).pathname.split("/").at(-1);
    if (route.request().method() === "PUT") writes.push(route.request().postDataJSON());
    return answers[key] ? route.fulfill({ json: { ok: true, value: answers[key] } }) : route.continue();
  });
  return { url: `http://127.0.0.1:${server.address().port}`, writes, close: async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    if ((await realpath(directory)) !== directory || !directory.startsWith(join(await realpath(tmpdir()), "ovm-source-ui-"))) throw new Error("Unexpected source fixture cleanup target");
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } };
}

for (const [source, label] of [["ov.conf", "from legacy ov.conf"], ["host", "from loaded host configuration"]]) {
  test(`legacy cards show ${source} sources without copying an effective peer into a DSH draft`, async ({ page }) => {
    const f = await fixture(page, { scope: source, tuning: source, peer: source });
    try {
      await page.goto(f.url);
      const scope = page.getByRole("region", { name: "Project memory isolation", exact: true });
      const tuning = page.getByRole("region", { name: "Recall tuning", exact: true });
      const peer = page.getByRole("region", { name: "Project peer id (advanced)", exact: true });
      await expect(scope.getByText(label, { exact: false })).toBeVisible();
      await expect(scope.getByText(/This form changes DSH overrides only/)).toBeVisible();
      // Each field names its own source; the panel starts folded like the rest.
      await tuning.locator("summary").click();
      await expect(tuning.getByText(label, { exact: false }).first()).toBeVisible();
      await expect(tuning.getByText(/scoreThreshold/).first()).toBeVisible();
      await expect(peer.getByText(label, { exact: false })).toBeVisible();
      await expect(peer.getByText(/external-project/)).toBeVisible();
      await peer.locator("summary").click();
      await expect(peer.getByRole("textbox", { name: "Project peer id (advanced)", exact: true })).toHaveValue("");
      await expect(scope.getByRole("tab", { name: "isolated by project" })).toBeEnabled();
      expect(f.writes).toEqual([]);
    } finally { await f.close(); }
  });
}

for (const [target, title] of [["scope", "Project memory isolation"], ["tuning", "Recall tuning"], ["peer", "Project peer id (advanced)"]]) {
  test(`a non-string ${target} source cannot masquerade as an editable configuration layer`, async ({ page }) => {
    const f = await fixture(page, { scope: "plugin.dsh", tuning: "plugin.dsh", peer: "plugin.dsh", [target]: ["env"] });
    try {
      await page.goto(f.url);
      const region = page.getByRole("region", { name: title, exact: true });
      await expect(region.getByText(/Configuration source could not be verified/)).toBeVisible();
      await expect(region.locator("input, select, textarea, button")).toHaveCount(0);
      expect(f.writes).toEqual([]);
    } finally { await f.close(); }
  });
}
