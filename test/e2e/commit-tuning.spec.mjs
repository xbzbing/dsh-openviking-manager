import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { build } from "esbuild";
import { bindFixtureCwd, managerFixtureOptions } from "../fixtures/manager-env.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const revision = "a".repeat(64);
const knob = (value, envVar, extra = {}) => ({ value, default: value, source: "default", configured: false, envVar, envOverride: "", workspaceLayer: "", fileValue: null, ...extra });
const ready = (extra = {}) => ({ kind: "ready", revision, restartPending: false, knobs: {
  commitTokenThreshold: knob(100000, "OPENVIKING_COMMIT_TOKEN_THRESHOLD"),
  commitIdleSeconds: knob(1800, "OPENVIKING_COMMIT_IDLE_SECONDS"),
  autoCommitOnCompact: knob(true, "OPENVIKING_AUTO_COMMIT_ON_COMPACT"),
}, ...extra });
const card = (page) => page.getByRole("region", { name: "Capture and commit" });
const save = (page) => card(page).getByRole("button", { name: "Save commit settings" });
const confirm = (page) => card(page).getByRole("checkbox", { name: "I understand the reload and final-commit risk" });

async function startFixture(componentOnly = false) {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ov-commit-ui-"));
  const configPath = join(directory, "ovcli.conf");
  // Keep unrelated legacy first-load defaults pinned. These tests measure only
  // the new commit card's requests, not recall initialization.
  await writeFile(configPath, JSON.stringify({ url: "http://127.0.0.1:8008", account: "personal", user: "alice", plugin: {
    recallPeerScope: "actor", scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000,
    peerSource: ["{git_remote}", "{git_root}", "{cwd}"],
  } }), { mode: 0o600 });
  const script = componentOnly ? (await build({ absWorkingDir: root, bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
    // The card renders platform primitives; without a shell the harness uses
    // the same shim the shipped standalone bundle uses.
    alias: { "@deepseek-ai/dsh-client-ui-primitives": join(root, "src/client/primitives.shim.tsx") },
    stdin: { resolveDir: root, loader: "tsx", contents: [
      'import { useState } from "react";',
      'import { createRoot } from "react-dom/client";',
      'import { CommitTuningCard } from "./src/client/commit-tuning-card.tsx";',
      'import { createTranslation } from "./src/client/i18n.ts";',
      'import { installManagerStyles } from "./src/client/styles.ts";',
      'installManagerStyles();',
      // A deliberately abort-ignoring transport proves generation checks, not
      // merely native fetch abort. These are fixture controls, not product UI.
      'const transport = (url, init) => fetch(url, { ...init, signal: undefined });',
      'const t = createTranslation("en");',
      'function Harness() {',
      '  const [cwd, setCwd] = useState("/first");',
      '  const [prefix, setPrefix] = useState("/plugins/dsh-openviking-manager/api");',
      '  const [mounted, setMounted] = useState(true);',
      '  return <div className="ovm-shell"><button onClick={() => setCwd("/second")}>Switch workspace</button><button onClick={() => setPrefix("/other-api")}>Switch API</button><button onClick={() => setPrefix("https://example.invalid/api")}>External API</button><button onClick={() => setMounted(false)}>Unmount</button>{mounted && <CommitTuningCard apiPrefix={prefix} cwd={cwd} fetchFn={transport} t={t} />}</div>;',
      '}',
      'createRoot(document.getElementById("root")).render(<Harness />);',
    ].join("\n") },
  })).outputFiles[0].contents : await readFile(join(root, "lib/standalone.js"));
  const api = await import(join(root, "lib/manager-api.js"));
  const routes = new Map(api.makeManagerRoutes(managerFixtureOptions(directory, { ovcliPath: configPath })).map((route) => [route.path, route.handler]));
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
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeIdleConnections?.();
    setTimeout(() => server.closeAllConnections?.(), 500).unref();
  }) };
}

async function openCard(page, respond, options = {}) {
  const fixture = await startFixture(options.componentOnly);
  // Install intercepts before navigation: the initial GET is an acceptance
  // condition and must never race a route registered after goto.
  await page.route(`${fixture.url}/**/commit-tuning**`, respond);
  if (options.zh) await page.addInitScript(() => Object.defineProperty(navigator, "language", { configurable: true, value: "zh-CN" }));
  try {
    await page.goto(fixture.url);
    await expandCard(page);
    return fixture;
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

/** The card starts folded like every other panel; open it before touching fields. */
async function expandCard(page) {
  // The card mounts after its first GET, and its title follows the locale.
  const details = page.locator("section[aria-label='Capture and commit'] details, section[aria-label='捕获与提交'] details");
  try { await details.first().waitFor({ state: "attached", timeout: 10_000 }); } catch { return; }
  if (!(await details.first().evaluate((element) => element.open))) await details.first().locator("summary").click();
}

test("commit card loads effective defaults without writing and recommendations only change the draft", async ({ page }) => {
  const methods = [];
  const fixture = await openCard(page, async (route) => {
    methods.push(route.request().method());
    await route.fulfill({ json: { ok: true, value: ready() } });
  });
  try {
    await expect(card(page)).toBeVisible();
    await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toHaveValue("");
    await expect(card(page).getByText("Effective: 100000 · Source: official default", { exact: true })).toBeVisible();
    await expect(save(page)).toBeDisabled();
    await card(page).getByRole("button", { name: "Use suggested values" }).click();
    await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toHaveValue("250000");
    await expect(card(page).getByLabel("Idle commit delay (seconds)", { exact: true })).toHaveValue("0");
    await expect(card(page).getByLabel("Commit on compaction", { exact: true })).toHaveAttribute("data-value", "false");
    await expect(card(page).getByText("commitTokenThreshold: inherit → 250000", { exact: true })).toBeVisible();
    await expect(card(page).getByText(/the old instance may do one final commit for sessions it already opened/)).toBeVisible();
    await expect(save(page)).toBeDisabled();
    expect(methods).toEqual(["GET"]);
  } finally { await fixture.close(); }
});

test("saving sends all three file values only after acknowledgement and reports reload separately", async ({ page }) => {
  const puts = [];
  const fixture = await openCard(page, async (route) => {
    if (route.request().method() === "PUT") {
      puts.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, value: { ...ready({ revision: "b".repeat(64) }), restartPending: true,
        save: { changed: true, revision: "b".repeat(64) }, restart: { restarted: false, count: 0, reason: "private backend details" },
      } } });
    }
    await route.fulfill({ json: { ok: true, value: ready({ knobs: {
      ...ready().knobs,
      commitTokenThreshold: knob(900000, "OPENVIKING_COMMIT_TOKEN_THRESHOLD", { source: "env", configured: true, envOverride: "900000", fileValue: 200000 }),
      commitIdleSeconds: knob(1800, "OPENVIKING_COMMIT_IDLE_SECONDS", { source: "plugin", configured: true }),
    } }) } });
  });
  try {
    await expect(card(page)).toBeVisible();
    await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toHaveValue("200000");
    await expect(card(page).getByText(/Effective: 900000/)).toBeVisible();
    await expect(card(page).getByText(/OPENVIKING_COMMIT_TOKEN_THRESHOLD/)).toBeVisible();
    await card(page).getByLabel("Idle commit delay (seconds)", { exact: true }).fill("120");
    await expect(card(page).getByText(/positive values below 300/)).toBeVisible();
    await confirm(page).check();
    await save(page).click();
    await expect(card(page).getByRole("status")).toContainText("Saved, but reload was not confirmed");
    expect(puts).toEqual([{ revision, values: { commitTokenThreshold: 200000, commitIdleSeconds: 120, autoCommitOnCompact: null } }]);
    await expect(card(page)).not.toContainText("private backend details");
    await expect(card(page)).not.toContainText("new setting is active");
  } finally { await fixture.close(); }
});

test("stale revision rereads once without retrying the write or discarding the user draft", async ({ page }) => {
  let gets = 0;
  const puts = [];
  const fixture = await openCard(page, async (route) => {
    if (route.request().method() === "PUT") {
      puts.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { ok: false, code: "config-revision-conflict", error: "secret server details" } });
    }
    gets += 1;
    await route.fulfill({ json: { ok: true, value: ready({ revision: gets === 1 ? revision : "b".repeat(64), knobs: {
      ...ready().knobs,
      commitIdleSeconds: knob(gets === 1 ? 1800 : 600, "OPENVIKING_COMMIT_IDLE_SECONDS", { source: "plugin.dsh", configured: true, fileValue: gets === 1 ? 1800 : 600 }),
    } }) } });
  });
  try {
    await expect(card(page)).toBeVisible();
    await card(page).getByLabel("Commit token threshold", { exact: true }).fill("250000");
    await confirm(page).check();
    await save(page).click();
    await expect(card(page).getByRole("status")).toContainText("Configuration changed elsewhere");
    await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toHaveValue("250000");
    // The new revision must not let an untouched old field overwrite the
    // external edit. Keep only the user's dirty draft, refresh other fields.
    await expect(card(page).getByLabel("Idle commit delay (seconds)", { exact: true })).toHaveValue("600");
    await expect(confirm(page)).not.toBeChecked();
    expect(gets).toBe(2);
    expect(puts).toHaveLength(1);
    await expect(card(page)).not.toContainText("secret server details");
  } finally { await fixture.close(); }
});

test("restoring inheritance sends three nulls and distinguishes confirmed reload from effective overrides", async ({ page }) => {
  const puts = [];
  const initial = ready({ knobs: {
    commitTokenThreshold: knob(200000, "OPENVIKING_COMMIT_TOKEN_THRESHOLD", { source: "plugin.dsh", configured: true, fileValue: 200000 }),
    commitIdleSeconds: knob(600, "OPENVIKING_COMMIT_IDLE_SECONDS", { source: "plugin.dsh", configured: true, fileValue: 600 }),
    autoCommitOnCompact: knob(false, "OPENVIKING_AUTO_COMMIT_ON_COMPACT", { source: "plugin.dsh", configured: true, fileValue: false }),
  } });
  const fixture = await openCard(page, async (route) => {
    if (route.request().method() === "PUT") {
      puts.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, value: { ...ready({ revision: "b".repeat(64) }),
        save: { changed: true, revision: "b".repeat(64) }, restart: { restarted: true, count: 1 },
      } } });
    }
    await route.fulfill({ json: { ok: true, value: initial } });
  });
  try {
    await expect(card(page).getByLabel("Commit on compaction", { exact: true })).toHaveAttribute("data-value", "false");
    await card(page).getByRole("button", { name: "Restore DSH inheritance" }).click();
    await expect(card(page).getByText(/this may not restore official defaults/)).toBeVisible();
    await expect(card(page).getByLabel("Commit on compaction", { exact: true })).toHaveAttribute("data-value", "");
    await confirm(page).check();
    await save(page).click();
    await expect(card(page).getByRole("status")).toContainText("the official plugin confirmed a reload");
    expect(puts).toEqual([{ revision, values: { commitTokenThreshold: null, commitIdleSeconds: null, autoCommitOnCompact: null } }]);
    await expect(save(page)).toBeDisabled();
  } finally { await fixture.close(); }
});

test("workspace override stays read-only as an effective value and is not copied by an unrelated file edit", async ({ page }) => {
  const puts = [];
  const fixture = await openCard(page, async (route) => {
    if (route.request().method() === "PUT") {
      puts.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, value: { ...ready(),
        save: { changed: false, revision }, restart: { restarted: false, count: 0 },
      } } });
    }
    await route.fulfill({ json: { ok: true, value: ready({ knobs: { ...ready().knobs,
      commitTokenThreshold: knob(900000, "OPENVIKING_COMMIT_TOKEN_THRESHOLD", { source: "workspace", configured: true, workspaceLayer: ".openviking/config.json" }),
    } }) } });
  });
  try {
    await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toHaveValue("");
    await expect(card(page).getByText(/Workspace configuration outranks file settings/)).toBeVisible();
    await card(page).getByLabel("Idle commit delay (seconds)", { exact: true }).fill("0");
    await confirm(page).check();
    await save(page).click();
    await expect(card(page).getByRole("status")).toContainText("nothing was written and no reload was requested");
    expect(puts).toEqual([{ revision, values: { commitTokenThreshold: null, commitIdleSeconds: 0, autoCommitOnCompact: null } }]);
  } finally { await fixture.close(); }
});

for (const [source, label, warning] of [
  ["ov.conf", "legacy ov.conf", "This card does not edit ov.conf"],
  ["host", "loaded host configuration", "This card does not edit host configuration"],
]) test(`${source} effective values are labelled without copying them into DSH drafts`, async ({ page }) => {
  const puts = [];
  const fixture = await openCard(page, (route) => {
    if (route.request().method() === "PUT") {
      puts.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, value: { ...ready(), save: { changed: false, revision }, restart: { restarted: false, count: 0 } } } });
    }
    return route.fulfill({ json: { ok: true, value: ready({ knobs: { ...ready().knobs,
      commitTokenThreshold: knob(900000, "OPENVIKING_COMMIT_TOKEN_THRESHOLD", { source, configured: true, fileValue: 200000 }),
    } }) } });
  });
  try {
    const threshold = card(page).getByLabel("Commit token threshold", { exact: true });
    await expect(threshold).toHaveValue("200000");
    await expect(threshold).toBeEnabled();
    await expect(card(page).getByText(`Effective: 900000 · Source: ${label}`, { exact: true })).toBeVisible();
    await expect(card(page).getByText(warning, { exact: false })).toBeVisible();
    await card(page).getByLabel("Idle commit delay (seconds)", { exact: true }).fill("0");
    await confirm(page).check();
    await save(page).click();
    await expect(card(page).getByRole("status")).toContainText("nothing was written");
    expect(puts[0].values).toEqual({ commitTokenThreshold: 200000, commitIdleSeconds: 0, autoCommitOnCompact: null });
  } finally { await fixture.close(); }
});

test("unknown runtime acknowledgement is a neutral hint, not a warning", async ({ page }) => {
  const fixture = await openCard(page, (route) => route.fulfill({ json: { ok: true, value: ready({ restartPending: true, runtimeState: "unknown" }) } }));
  try {
    const notice = card(page).getByText(/This process has no reload on record/);
    await expect(notice).toBeVisible();
    await expect(notice).toHaveClass(/ovm-hint/);
    await expect(notice).not.toHaveClass(/ovm-warning/);
    await expect(card(page)).not.toContainText("This file has changes");
    await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toBeEnabled();
    await expect(save(page)).toBeDisabled();
  } finally { await fixture.close(); }
});

test("a file changed after the last reload keeps the warning style", async ({ page }) => {
  const fixture = await openCard(page, (route) => route.fulfill({ json: { ok: true, value: ready({ restartPending: true, runtimeState: "pending" }) } }));
  try {
    const notice = card(page).getByText(/The configuration changed after the last reload/);
    await expect(notice).toBeVisible();
    await expect(notice).toHaveClass(/ovm-warning/);
  } finally { await fixture.close(); }
});

test("invalid numeric drafts expose field errors to keyboard and screen-reader users without sending PUT", async ({ page }) => {
  const methods = [];
  const fixture = await openCard(page, route => {
    methods.push(route.request().method());
    return route.fulfill({ json: { ok: true, value: ready() } });
  });
  try {
    const threshold = card(page).getByLabel("Commit token threshold", { exact: true });
    const idle = card(page).getByLabel("Idle commit delay (seconds)", { exact: true });
    await threshold.fill("999");
    await expect(threshold).toHaveAttribute("aria-invalid", "true");
    await expect(threshold).toHaveAccessibleDescription(/Enter an integer from 1000 to 1000000, or leave empty/);
    await expect(idle).toHaveAttribute("aria-invalid", "false");
    await threshold.fill("250000");
    await idle.fill("604801");
    await expect(threshold).toHaveAttribute("aria-invalid", "false");
    await expect(idle).toHaveAttribute("aria-invalid", "true");
    await expect(idle).toHaveAccessibleDescription(/Enter an integer from 0 to 604800, or leave empty/);
    await confirm(page).check();
    await expect(save(page)).toBeDisabled();
    await idle.fill("0");
    await expect(idle).toHaveAttribute("aria-invalid", "false");
    await expect(card(page).getByText(/Enter an integer from 0 to 604800, or leave empty/)).toHaveCount(0);
    methods.forEach(method => expect(method).toBe("GET"));
  } finally { await fixture.close(); }
});

for (const [name, value] of [
  ["unknown source", ready({ knobs: { ...ready().knobs, commitTokenThreshold: knob(100000, "OPENVIKING_COMMIT_TOKEN_THRESHOLD", { source: "secret-server-value" }) } })],
  ["non-string source", ready({ knobs: { ...ready().knobs, commitTokenThreshold: knob(100000, "OPENVIKING_COMMIT_TOKEN_THRESHOLD", { source: ["default"] }) } })],
  ["raw environment data", ready({ knobs: { ...ready().knobs, commitTokenThreshold: knob(100000, "OPENVIKING_COMMIT_TOKEN_THRESHOLD", { source: "env", envOverride: "secret-server-value" }) } })],
  ["missing knob", ready({ knobs: { ...ready().knobs, autoCommitOnCompact: undefined } })],
  ["unknown runtime acknowledgement", ready({ runtimeState: "secret-server-value" })],
  ["non-string runtime acknowledgement", ready({ runtimeState: ["unknown"] })],
]) test(`malformed ${name} never renders untrusted details or writable controls`, async ({ page }) => {
  const fixture = await openCard(page, (route) => route.fulfill({ json: { ok: true, value, error: "secret-server-value" } }));
  try {
    await expect(card(page).getByText(/Unable to read or save commit settings/)).toBeVisible();
    await expect(card(page)).not.toContainText("secret-server-value");
    await expect(save(page)).toHaveCount(0);
    await expect(card(page).getByRole("button", { name: "Reread commit settings" })).toBeEnabled();
  } finally { await fixture.close(); }
});

test("unavailable schema uses local copy rather than server reason", async ({ page }) => {
  const fixture = await openCard(page, (route) => route.fulfill({ json: { ok: true, value: { kind: "unavailable", revision, reason: "secret-server-value" } } }));
  try {
    await expect(card(page).getByText(/Commit settings are unavailable/)).toBeVisible();
    await expect(card(page)).not.toContainText("secret-server-value");
    await expect(save(page)).toHaveCount(0);
  } finally { await fixture.close(); }
});

test("Chinese narrow-screen card is keyboard operable and recommendation never sends PUT", async ({ page }) => {
  const methods = [];
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width: 320, height: 900 });
  const fixture = await openCard(page, (route) => {
    methods.push(route.request().method());
    return route.fulfill({ json: { ok: true, value: ready() } });
  }, { zh: true });
  try {
    const zhCard = page.getByRole("region", { name: "捕获与提交" });
    const suggestion = zhCard.getByRole("button", { name: "使用建议值" });
    await suggestion.focus();
    await page.keyboard.press("Enter");
    await expect(zhCard.getByLabel("提交 Token 阈值", { exact: true })).toHaveValue("250000");
    await expect(zhCard.getByText(/正数小于 300 时实际请求会提升至 300 秒/)).toBeVisible();
    await expect(zhCard.getByText(/不关闭 end\/teardown 提交/)).toBeVisible();
    await zhCard.getByRole("checkbox", { name: "我已了解重载与末次提交风险" }).focus();
    await page.keyboard.press("Space");
    await expect(zhCard.getByRole("button", { name: "保存提交设置" })).toBeEnabled();
    expect(methods).toEqual(["GET"]);
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally { await fixture.close(); }
});

test("delayed GET from the previous workspace cannot replace the current view, even when transport ignores abort", async ({ page }) => {
  let delayed;
  const urls = [];
  const fixture = await openCard(page, async (route) => {
    urls.push(route.request().url());
    if (new URL(route.request().url()).searchParams.get("cwd") === "/first") { delayed = route; return; }
    await route.fulfill({ json: { ok: true, value: ready({ revision: "b".repeat(64), knobs: { ...ready().knobs,
      commitTokenThreshold: knob(200000, "OPENVIKING_COMMIT_TOKEN_THRESHOLD", { source: "plugin.dsh", configured: true, fileValue: 200000 }),
    } }) } });
  }, { componentOnly: true });
  try {
    await expect.poll(() => !!delayed).toBe(true);
    await page.getByRole("button", { name: "Switch workspace" }).click();
    await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toHaveValue("200000");
    const oldFinished = page.waitForResponse((response) => response.url() === urls[0]);
    await delayed.fulfill({ json: { ok: true, value: ready({ knobs: { ...ready().knobs,
      commitTokenThreshold: knob(900000, "OPENVIKING_COMMIT_TOKEN_THRESHOLD", { source: "plugin.dsh", configured: true, fileValue: 900000 }),
    } }) } });
    await (await oldFinished).finished();
    await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toHaveValue("200000");
    expect(urls.map((url) => new URL(url).searchParams.get("cwd"))).toEqual(["/first", "/second"]);
  } finally { await fixture.close(); }
});

test("delayed PUT cannot publish a save result after API switch or cause cleanup writes", async ({ page }) => {
  let delayedPut;
  const methods = [];
  const fixture = await openCard(page, async (route) => {
    methods.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`);
    if (route.request().method() === "PUT") { delayedPut = route; return; }
    await route.fulfill({ json: { ok: true, value: ready({ revision: route.request().url().includes("/other-api/") ? "b".repeat(64) : revision }) } });
  }, { componentOnly: true });
  try {
    await card(page).getByRole("button", { name: "Use suggested values" }).click();
    await confirm(page).check();
    await save(page).click();
    await expect.poll(() => !!delayedPut).toBe(true);
    await page.getByRole("button", { name: "Switch API" }).click();
    await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toHaveValue("");
    const oldFinished = page.waitForResponse((response) => response.request().method() === "PUT");
    await delayedPut.fulfill({ json: { ok: true, value: { ...ready(),
      save: { changed: true, revision }, restart: { restarted: true, count: 1 },
    } } });
    await (await oldFinished).finished();
    await expect(card(page).getByRole("status")).toHaveCount(0);
    await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toHaveValue("");
    await page.getByRole("button", { name: "Unmount", exact: true }).click();
    await expect(card(page)).toHaveCount(0);
    expect(methods).toEqual(["GET /plugins/dsh-openviking-manager/api/commit-tuning", "PUT /plugins/dsh-openviking-manager/api/commit-tuning", "GET /other-api/commit-tuning"]);
  } finally { await fixture.close(); }
});

test("changing apiPrefix to another origin never dispatches a request there", async ({ page }) => {
  const requests = [];
  const fixture = await openCard(page, (route) => route.fulfill({ json: { ok: true, value: ready() } }), { componentOnly: true });
  await page.route("https://example.invalid/**", (route) => { requests.push(route.request().url()); return route.abort(); });
  try {
    await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "External API" }).click();
    await expect(card(page).getByText(/Unable to read or save commit settings/)).toBeVisible();
    await expect(save(page)).toHaveCount(0);
    expect(requests).toEqual([]);
  } finally { await fixture.close(); }
});

for (const [name, response, message, keepsDraft] of [
  ["validation rejection", { status: 400, json: { ok: false, error: "secret-server-value" } }, "Invalid commit values", true],
  ["unavailable conflict", { status: 409, json: { ok: false, code: "commit-tuning-unavailable", error: "secret-server-value" } }, "Commit settings are unavailable", false],
  ["malformed HTML", { status: 200, contentType: "text/html", body: "<html>secret-server-value</html>" }, "Unable to read or save commit settings", false],
]) test(`PUT ${name} uses local feedback without retry or leaking response text`, async ({ page }) => {
  const methods = [];
  const fixture = await openCard(page, (route) => {
    methods.push(route.request().method());
    return route.fulfill(route.request().method() === "PUT" ? response : { json: { ok: true, value: ready() } });
  });
  try {
    await card(page).getByRole("button", { name: "Use suggested values" }).click();
    await confirm(page).check();
    await save(page).click();
    await expect(card(page).getByText(message, { exact: false })).toBeVisible();
    await expect(card(page)).not.toContainText("secret-server-value");
    expect(methods).toEqual(["GET", "PUT"]);
    if (keepsDraft) {
      await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toHaveValue("250000");
      await expect(confirm(page)).not.toBeChecked();
      await expect(save(page)).toBeDisabled();
    } else await expect(save(page)).toHaveCount(0);
  } finally { await fixture.close(); }
});
