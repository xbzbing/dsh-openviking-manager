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
const rule = ["{git_remote}", "{git_root}", "{cwd}"];
async function fixture(source) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "ovm-peer-source-origin-")));
  const ovcliPath = join(directory, "ovcli.conf");
  const ovconfPath = join(directory, "ov.conf");
  const original = { url: "http://127.0.0.1:8008", plugin: { dsh: { recallPeerScope: "actor", scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000 } } };
  const legacy = source === "ov.conf" ? { dsh: { peerSource: "none" } } : {};
  const text = JSON.stringify(original);
  await writeFile(ovcliPath, text, { mode: 0o600 });
  await writeFile(ovconfPath, JSON.stringify(legacy), { mode: 0o600 });
  const script = await readFile(join(root, "lib/standalone.js"));
  const { makeManagerRoutes } = await import(join(root, "lib/manager-api.js"));
  const requests = [];
  const routes = new Map(makeManagerRoutes(managerFixtureOptions(directory, {
    ovcliPath, ovconfPath, env: source === "env" ? { OPENVIKING_PEER_SOURCE: "none" } : {},
    commitContext: () => ({ input: source === "host" ? { peerSource: "none" } : {}, officialPackageDir, cwd: directory }),
  })).map(route => [route.path, route.handler]));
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
  return { url, directory, ovcliPath, ovconfPath, original, text, legacy, requests, close: async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    if ((await realpath(directory)) !== directory || !directory.startsWith(join(await realpath(tmpdir()), "ovm-peer-source-origin-"))) throw new Error("Unexpected source fixture cleanup target");
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } };
}

for (const [source, label] of [["host", "from loaded host configuration"], ["ov.conf", "from legacy ov.conf"], ["env", "from the environment"]]) {
  test(`opening an actual ${source} none policy never automatically writes the suggested peer rule`, async ({ page }) => {
    const f = await fixture(source);
    try {
      const response = await fetch(`${f.url}/plugins/dsh-openviking-manager/api/peer-source`);
      expect(response.status).toBe(200);
      expect((await response.json()).value).toMatchObject({ choice: "none", templates: [], origin: source, configured: true });
      await page.goto(f.url);
      const card = page.getByRole("region", { name: "Memory isolation rule", exact: true });
      const trigger = card.getByRole("button", { name: "Peer source", exact: true });
      await expect(trigger).toContainText("Off (user-level space)");
      await expect(card.getByText(label, { exact: false })).toBeVisible();
      if (source === "env") await expect(trigger).toBeDisabled();
      else await expect(trigger).toBeEnabled();
      expect(await readFile(f.ovcliPath, "utf8")).toBe(f.text);
      expect(JSON.parse(await readFile(f.ovconfPath, "utf8"))).toEqual(f.legacy);
      expect(f.requests.filter(request => request.method === "PUT" && request.path.endsWith("/peer-source"))).toEqual([]);
      if (source !== "env") {
        const saved = page.waitForResponse(value => value.request().method() === "PUT" && new URL(value.url()).pathname.endsWith("/peer-source"));
        await trigger.click();
        await card.getByRole("menuitem", { name: /Repository first/ }).click();
        expect((await saved).status()).toBe(200);
        await expect(trigger).toContainText("Repository first");
        expect(JSON.parse(await readFile(f.ovcliPath, "utf8")).plugin.dsh.peerSource).toEqual(rule);
        expect(f.requests.filter(request => request.method === "PUT" && request.path.endsWith("/peer-source"))).toHaveLength(1);
        expect(JSON.parse(await readFile(f.ovconfPath, "utf8"))).toEqual(f.legacy);
      }
    } finally { await f.close(); }
  });
}

for (const [name, patch] of [
  ["non-string origin", { origin: ["default"] }],
  ["malformed configured flag", { origin: "default", configured: "true" }],
  ["invalid runtime acknowledgement", { runtimeState: ["confirmed-plan"] }],
]) test(`a ${name} cannot trigger automatic peer-rule initialization`, async ({ page }) => {
  const f = await fixture("host");
  await page.route("**/api/peer-source", async route => {
    const response = await route.fetch();
    const body = await response.json();
    Object.assign(body.value, patch);
    await route.fulfill({ json: body });
  });
  try {
    await page.goto(f.url);
    await expect(page.getByRole("region", { name: "Memory isolation rule", exact: true }).getByText(/Configuration source could not be verified/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Peer source", exact: true })).toHaveCount(0);
    expect(await readFile(f.ovcliPath, "utf8")).toBe(f.text);
    expect(f.requests.filter(request => request.method === "PUT" && request.path.endsWith("/peer-source"))).toEqual([]);
  } finally { await f.close(); }
});

test("a legacy default source without configured metadata cannot authorize automatic writes", async ({ page }) => {
  const f = await fixture("host");
  await page.route("**/api/peer-source", async route => {
    const response = await route.fetch();
    const body = await response.json();
    Object.assign(body.value, { origin: "default", choice: "git", templates: ["{git_remote}", "{git_root}"] });
    delete body.value.configured;
    await route.fulfill({ json: body });
  });
  try {
    await page.goto(f.url);
    const card = page.getByRole("region", { name: "Memory isolation rule", exact: true });
    const trigger = card.getByRole("button", { name: "Peer source", exact: true });
    await expect(trigger).toContainText("Repository only");
    await expect(trigger).toBeEnabled();
    expect(await readFile(f.ovcliPath, "utf8")).toBe(f.text);
    expect(f.requests.filter(request => request.method === "PUT" && request.path.endsWith("/peer-source"))).toEqual([]);
  } finally { await f.close(); }
});
