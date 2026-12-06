import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { test, expect } from "@playwright/test";
import { bindFixtureCwd, managerFixtureOptions } from "../fixtures/manager-env.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const action = "Toggle OpenViking memory for this session";
const modeLabel = "OpenViking memory mode for this session";
let harness;

test.beforeAll(async () => {
  const result = await build({
    stdin: { resolveDir: root, sourcefile: "read-mode-harness.tsx", loader: "tsx", contents: [
      'import { useState } from "react";',
      'import { createRoot } from "react-dom/client";',
      'import { OpenVikingToggle } from "./src/client/ov-toggle.tsx";',
      'import { createTranslation } from "./src/client/i18n.ts";',
      'function Harness() { const [id, setId] = useState("A"); const [api, setApi] = useState("/api"); const [mounted, setMounted] = useState(true); return <>',
      '<button onClick={() => setId("B")}>Switch session</button>',
      '<button onClick={() => setApi("/other")}>Switch API</button>',
      '<button onClick={() => setMounted(!mounted)}>Mount toggle</button>',
      '{mounted ? <OpenVikingToggle sessionId={id} apiPrefix={api} t={createTranslation("en")} /> : null}',
      '</>; }',
      'createRoot(document.getElementById("root")).render(<Harness />);',
    ].join("\n") },
    bundle: true, write: false, jsx: "automatic", platform: "browser", format: "iife",
  });
  harness = result.outputFiles[0].text;
});

function latch() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function value(sessionId = "A", mode = "full") {
  return { sessionId, mode, enabled: mode !== "off", available: true, canRead: mode !== "off", canWrite: mode === "full" };
}

async function harnessFixture() {
  const server = createServer((req, res) => {
    if (req.url === "/app.js") return res.writeHead(200, { "content-type": "application/javascript" }).end(harness);
    res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><div id="root"></div><script src="/app.js"></script>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections(); await closed;
    },
  };
}

async function describedReason(toggle) {
  return toggle.evaluate((element) => {
    const id = element.getAttribute("aria-describedby");
    return id ? document.getElementById(id)?.textContent ?? "" : "";
  });
}

async function standaloneFixture() {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ov-mode-e2e-"));
  const ovcliPath = join(directory, "ovcli.conf");
  const preferencesPath = join(directory, "preferences.json");
  await writeFile(ovcliPath, JSON.stringify({
    url: "http://127.0.0.1:8008", account: "personal", user: "alice",
    plugin: { dsh: { recallPeerScope: "actor", scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000 } },
  }));
  await writeFile(preferencesPath, JSON.stringify({ showInputToggle: true }));
  const script = await readFile(join(root, "lib", "standalone.js"));
  const { makeManagerRoutes } = await import(join(root, "lib", "manager-api.js"));
  const routes = new Map(makeManagerRoutes(managerFixtureOptions(directory, {
    ovcliPath, preferencesPath, sessionGateStatus: () => ({ available: true, kind: "flow" }),
  })).map((route) => [route.path, route.handler]));
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/") return res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><html lang="en"><body><div id="root"></div><script src="/app.js"></script></body></html>');
    if (url.pathname === "/app.js") return res.writeHead(200, { "content-type": "application/javascript" }).end(script);
    bindFixtureCwd(req, url, directory);
    const handler = routes.get(url.pathname);
    if (handler) return handler(req, res);
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections(); await closed;
    },
  };
}

test("GET read-only mode displays reading on and writing off, not a writable on pill", async ({ page }) => {
  const f = await standaloneFixture();
  const writes = [];
  await page.route("**/session-toggle**", async (route) => {
    if (route.request().method() === "PUT") writes.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, value: {
      sessionId: "standalone-session", enabled: true, available: true,
      mode: "read-only", canRead: true, canWrite: false, reason: "subagent",
    } } });
  });
  try {
    await page.goto(f.url);
    const toggle = page.getByRole("button", { name: action });
    await expect(toggle).toHaveAttribute("aria-disabled", "false");
    await expect(toggle).toHaveAttribute("data-ovm-tip", /read-only.*reading on.*writing off/i);
    await expect(toggle).toHaveClass(/ovm-ovToggleReadOnly/);
    await expect(page.getByRole("combobox", { name: modeLabel })).toHaveValue("read-only");
    expect(writes).toEqual([]);
  } finally { await f.close(); }
});

test("explicit mode choices send mode only and follow the server's effective policy", async ({ page }) => {
  const f = await harnessFixture(), writes = [], arrived = latch(), release = latch();
  await page.route("**/session-toggle**", async (route) => {
    if (route.request().method() !== "PUT") return route.fulfill({ json: { ok: true, value: value() } });
    const body = route.request().postDataJSON(); writes.push(body);
    if (body.mode === "read-only") { arrived.resolve(); await release.promise; }
    // A formal subagent cannot become writable, even after requesting full.
    await route.fulfill({ json: { ok: true, value: value("A", body.mode === "off" ? "off" : "read-only") } });
  });
  try {
    await page.goto(f.url);
    const select = page.getByRole("combobox", { name: modeLabel });
    const toggle = page.getByRole("button", { name: action });
    await expect(select).toBeEnabled();
    expect(writes).toEqual([]);
    await select.selectOption("read-only"); await arrived.promise;
    await expect(select).toBeDisabled();
    await expect(select).toHaveValue("full");
    await expect(toggle).toHaveAttribute("aria-busy", "true");
    release.resolve();
    await expect(select).toHaveValue("read-only"); await expect(select).toBeEnabled();
    expect(await describedReason(toggle)).toMatch(/reading on.*writing off/i);
    expect(await describedReason(toggle)).toMatch(/may still incur costs/i);
    await select.selectOption("full");
    await expect(select).toHaveValue("read-only"); await expect(select).toBeEnabled();
    await expect(page.getByRole("status")).toContainText("Automatic session policy kept a stricter mode");
    expect(await describedReason(toggle)).toMatch(/Full restores automatic policy/);
    await select.selectOption("off");
    await expect(select).toHaveValue("off"); await expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(writes).toEqual([
      { sessionId: "A", mode: "read-only" }, { sessionId: "A", mode: "full" }, { sessionId: "A", mode: "off" },
    ]);
  } finally { release.resolve(); await f.close(); }
});

test("a refused off-to-full choice never confirms a mode update or retries the write", async ({ page }) => {
  const f = await harnessFixture(), writes = [];
  await page.route("**/session-toggle**", route => {
    if (route.request().method() === "PUT") {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { ok: false, code: "session-gate-unavailable", error: "private-server-detail" } });
    }
    return route.fulfill({ json: { ok: true, value: value("A", "off") } });
  });
  try {
    await page.goto(f.url);
    const select = page.getByRole("combobox", { name: modeLabel }), toggle = page.getByRole("button", { name: action });
    await expect(select).toHaveValue("off");
    await select.selectOption("full");
    await expect(toggle).not.toHaveAttribute("aria-pressed");
    await expect(select).toHaveValue("");
    await expect(select).toBeDisabled();
    await expect(page.getByRole("status")).toContainText("unavailable");
    await expect(page.locator("body")).not.toContainText("private-server-detail");
    expect(writes).toEqual([{ sessionId: "A", mode: "full" }]);
  } finally { await f.close(); }
});

test("legacy boolean button preserves true to off and false to full requests", async ({ page }) => {
  const f = await harnessFixture(), writes = [];
  let mode = "read-only";
  await page.route("**/session-toggle**", async (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON(); writes.push(body);
      mode = body.enabled ? "full" : "off";
    }
    await route.fulfill({ json: { ok: true, value: value("A", mode) } });
  });
  try {
    await page.goto(f.url);
    const toggle = page.getByRole("button", { name: action });
    await expect(toggle).toHaveAttribute("aria-disabled", "false");
    await toggle.click(); await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.click(); await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("combobox", { name: modeLabel })).toHaveValue("full");
    expect(writes).toEqual([{ sessionId: "A", enabled: false }, { sessionId: "A", enabled: true }]);
  } finally { await f.close(); }
});

for (const enabled of [true, false]) {
  test(`legacy response without mode falls back to ${enabled ? "full" : "off"}`, async ({ page }) => {
    const f = await harnessFixture();
    await page.route("**/session-toggle**", (route) => route.fulfill({ json: { ok: true, value: { sessionId: "A", enabled, available: true } } }));
    try {
      await page.goto(f.url);
      await expect(page.getByRole("combobox", { name: modeLabel })).toHaveValue(enabled ? "full" : "off");
    } finally { await f.close(); }
  });
}

for (const [name, patch] of [
  ["unknown mode", { mode: "future-mode" }],
  ["null mode", { mode: null }],
  ["mode contradicts enabled", { mode: "off", enabled: true }],
  ["read-only contradicts enabled", { mode: "read-only", enabled: false }],
  ["capabilities contradict mode", { canWrite: false }],
  ["foreign session", { sessionId: "foreign" }],
]) {
  test(`${name} cannot confirm a readable or writable mode`, async ({ page }) => {
    const f = await harnessFixture(), writes = [];
    await page.route("**/session-toggle**", (route) => {
      if (route.request().method() === "PUT") writes.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, value: { ...value(), ...patch } } });
    });
    try {
      await page.goto(f.url);
      const toggle = page.getByRole("button", { name: action });
      await expect(toggle).toHaveAttribute("data-ovm-tip", /Could not read/);
      await expect(toggle).not.toHaveAttribute("aria-pressed");
      await expect(page.getByRole("combobox", { name: modeLabel })).toBeDisabled();
      // aria-disabled keeps the button focusable; exercise its own guard,
      // rather than waiting for Playwright's enabled precondition forever.
      await toggle.click({ force: true }); expect(writes).toEqual([]);
    } finally { await f.close(); }
  });
}

for (const available of [false, undefined]) {
  test(`availability ${available} cannot report off success`, async ({ page }) => {
    const f = await harnessFixture();
    await page.route("**/session-toggle**", (route) => route.fulfill({ json: { ok: true, value: { ...value("A", "off"), available } } }));
    try {
      await page.goto(f.url);
      const toggle = page.getByRole("button", { name: action });
      await expect(toggle).toHaveAttribute("data-ovm-tip", /unavailable.*cannot confirm/);
      await expect(toggle).not.toHaveAttribute("aria-pressed");
      await expect(page.getByRole("combobox", { name: modeLabel })).toBeDisabled();
    } finally { await f.close(); }
  });
}

test("409 capability refusal after a choice is not a successful mode write", async ({ page }) => {
  const f = await harnessFixture(), writes = [];
  await page.route("**/session-toggle**", (route) => {
    if (route.request().method() !== "PUT") return route.fulfill({ json: { ok: true, value: value() } });
    writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { ok: false, code: "session-gate-unavailable", error: "internal diagnostic must not appear" } });
  });
  try {
    await page.goto(f.url);
    const select = page.getByRole("combobox", { name: modeLabel }), toggle = page.getByRole("button", { name: action });
    await expect(select).toBeEnabled(); await select.selectOption("off");
    await expect(select).toBeDisabled(); await expect(toggle).not.toHaveAttribute("aria-pressed");
    await expect(toggle).toHaveAttribute("data-ovm-tip", /unavailable.*cannot confirm/);
    await expect(page.locator("body")).not.toContainText("internal diagnostic must not appear");
    expect(writes).toEqual([{ sessionId: "A", mode: "off" }]);
  } finally { await f.close(); }
});

test("failed read retries on focus without writing and failed choices retain confirmed mode", async ({ page }) => {
  const f = await harnessFixture(), writes = [];
  let reads = 0;
  await page.route("**/session-toggle**", async (route) => {
    if (route.request().method() === "PUT") {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, value: { ...value("A", "off"), enabled: true } } });
    }
    if (++reads === 1) return route.abort("failed");
    await route.fulfill({ json: { ok: true, value: value("A", "read-only") } });
  });
  try {
    await page.goto(f.url);
    const select = page.getByRole("combobox", { name: modeLabel }), toggle = page.getByRole("button", { name: action });
    await expect(toggle).toHaveAttribute("data-ovm-tip", /Could not read/);
    await expect(select).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(select).toBeEnabled(); await expect(select).toHaveValue("read-only");
    expect(writes).toEqual([]);
    await select.selectOption("off");
    await expect(toggle).toHaveAttribute("data-ovm-tip", /Unable to update/);
    await expect(select).toHaveValue("read-only");
    await expect(toggle).toHaveClass(/ovm-ovToggleReadOnly/);
  } finally { await f.close(); }
});

for (const mutation of [false, true]) {
  for (const target of ["session", "API", "unmount"]) {
    test(`late ${mutation ? "mode PUT" : "mode GET"} cannot cross ${target}`, async ({ page }) => {
      const f = await harnessFixture(), arrived = latch(), release = latch(), writes = [];
      let held = false;
      await page.route("**/session-toggle**", async (route) => {
        const request = route.request(), url = new URL(request.url());
        const body = request.method() === "PUT" ? request.postDataJSON() : undefined;
        if (body) writes.push(body);
        const id = body?.sessionId ?? url.searchParams.get("sessionId");
        if (!held && url.pathname.startsWith("/api/") && id === "A" && (request.method() === "PUT") === mutation) {
          held = true; arrived.resolve(); await release.promise;
          try { await route.fulfill({ json: { ok: true, value: value("A", "full") } }); } catch { /* Aborted on target change. */ }
          return;
        }
        await route.fulfill({ json: { ok: true, value: value(id, "read-only") } });
      });
      try {
        await page.goto(f.url);
        const select = page.getByRole("combobox", { name: modeLabel });
        if (mutation) { await expect(select).toBeEnabled(); await select.selectOption("off"); }
        await arrived.promise;
        await page.getByRole("button", { name: target === "unmount" ? "Mount toggle" : `Switch ${target}` }).click();
        if (target === "unmount") await expect(select).toHaveCount(0);
        else { await expect(select).toBeEnabled(); await expect(select).toHaveValue("read-only"); }
        release.resolve();
        if (target === "unmount") {
          await page.getByRole("button", { name: "Mount toggle" }).click();
          await expect(select).toHaveValue("read-only");
        } else await expect(select).toHaveValue("read-only");
        expect(writes).toEqual(mutation ? [{ sessionId: "A", mode: "off" }] : []);
      } finally { release.resolve(); await f.close(); }
    });
  }
}

test("focus refresh cannot race a pending mode mutation", async ({ page }) => {
  const f = await harnessFixture(), arrived = latch(), release = latch();
  let reads = 0;
  await page.route("**/session-toggle**", async (route) => {
    if (route.request().method() === "GET") { reads++; return route.fulfill({ json: { ok: true, value: value() } }); }
    arrived.resolve(); await release.promise;
    await route.fulfill({ json: { ok: true, value: value("A", "off") } });
  });
  try {
    await page.goto(f.url);
    const select = page.getByRole("combobox", { name: modeLabel });
    await expect(select).toBeEnabled(); await select.selectOption("off"); await arrived.promise;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    expect(reads).toBe(1);
    release.resolve(); await expect(select).toHaveValue("off");
  } finally { release.resolve(); await f.close(); }
});
