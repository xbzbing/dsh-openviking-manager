import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync, fork } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { test, expect } from "@playwright/test";
import { root, modules, dependencyDirectory, runtimeAliases, assertReact19Dependencies } from "../../scripts/react19-runtime.mjs";

const card = page => page.getByRole("region", { name: "Capture and commit" });
let script;
let loaderBootstrap;
let productionClient;

function assertSingleReact(result) {
  const reactRoots = [...new Set(Object.keys(result.metafile.inputs).flatMap(input => {
    const absolute = resolve(root, input);
    const suffix = "/node_modules/react/";
    const index = absolute.lastIndexOf(suffix);
    return index === -1 ? [] : [absolute.slice(0, index + suffix.length - 1)];
  }))];
  expect(reactRoots).toEqual([join(modules, "react")]);
}

test.beforeAll(async () => {
  assertReact19Dependencies();
  // Reuse the existing standalone entry, not a replacement manager or renderer.
  // Only this in-memory test build resolves the external platform primitive to
  // the existing shim. The production loader remains external and unchanged.
  const result = await build({
    absWorkingDir: root, bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic", metafile: true,
    alias: runtimeAliases,
    stdin: { resolveDir: root, loader: "tsx", contents: [
      'import { version } from "react";',
      'import "./src/client/standalone.tsx";',
      'document.documentElement.dataset.reactVersion = version;',
    ].join("\n") },
  });
  assertSingleReact(result);
  script = result.outputFiles[0].text;
  // Minimal test host bridge: load the *shipped loader module*, execute apply,
  // and mount the actual registered slot components with one React19 seed.
  // No source ManagerForm/toggle imports and no second renderer are substituted.
  const bootstrap = await build({
    absWorkingDir: root, bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic", metafile: true,
    alias: runtimeAliases,
    stdin: { resolveDir: root, loader: "tsx", contents: [
      'import * as React from "react";',
      'import * as jsxRuntime from "react/jsx-runtime";',
      'import { createRoot } from "react-dom/client";',
      'import * as primitives from "./src/client/primitives.shim.tsx";',
      'import { createTranslation } from "./src/client/i18n.ts";',
      'const seeds = { react: React, "react/jsx-runtime": jsxRuntime, "@deepseek-ai/dsh-client-ui-primitives": primitives };',
      'window.__ModuleLoader__ = { load({ id, factory }) {',
      '  const imports = []; const plugin = factory(name => { imports.push(name); if (!(name in seeds)) throw new Error("Unexpected external: " + name); return seeds[name]; });',
      '  const registered = []; let dictionaries;',
      '  plugin.apply({ effect: fn => fn(), locale: { register: (_name, values) => { dictionaries = values; return () => {}; } }, slots: {',
      '    inject: (_name, fn) => fn(), register: (options, component) => { registered.push({ options, component }); return () => {}; },',
      '  } });',
      '  if (id !== "dsh-openviking-manager" || !dictionaries) throw new Error("Plugin did not register its dictionaries");',
      '  const config = registered.find(slot => slot.options.name === "plugins.bundle.config");',
      '  const input = registered.find(slot => slot.options.name === "conversation.input.left");',
      '  const t = createTranslation("en");',
      '  createRoot(document.getElementById("root")).render(React.createElement(React.StrictMode, null,',
      '    React.createElement("div", { className: "ovm-standaloneToggle" }, React.createElement(input.component, { ...input.options.inject("standalone-session"), t })),',
      '    React.createElement(config.component, { view: "detail", t })));',
      '  document.documentElement.dataset.reactVersion = React.version;',
      '  document.documentElement.dataset.registeredSlots = registered.map(slot => slot.options.name).join(",");',
      '  document.documentElement.dataset.reactImports = [...new Set(imports)].sort().join(",");',
      '} };',
    ].join("\n") },
  });
  assertSingleReact(bootstrap);
  loaderBootstrap = bootstrap.outputFiles[0].text;
  productionClient = await readFile(join(root, "lib/client.js"), "utf8");
});

async function startFixture(productionLoader = false) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "ovm-react19-compat-")));
  const workspace = join(directory, "workspace");
  const template = join(directory, "git-template");
  await mkdir(workspace); await mkdir(template);
  const gitConfig = join(directory, "git-global.conf");
  await writeFile(gitConfig, "");
  execFileSync("git", ["init", "--quiet", `--template=${template}`, workspace], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" },
  });
  const configPath = join(directory, "ovcli.conf");
  const original = { url: "http://127.0.0.1:8008", account: "personal", user: "alice", unknown: "preserve", plugin: {
    peerSource: ["{git_remote}", "{git_root}", "{cwd}"],
    dsh: { recallPeerScope: "actor", scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000,
      commitTokenThreshold: 200000, commitIdleSeconds: 600, autoCommitOnCompact: true },
  } };
  await writeFile(configPath, JSON.stringify(original), { mode: 0o600 });
  const preferencesPath = join(directory, "preferences.json");
  await writeFile(preferencesPath, JSON.stringify({ showInputToggle: true }), { mode: 0o600 });
  const home = join(directory, "openviking");
  const env = {
    OPENVIKING_HOME: home, OPENVIKING_STATE_DIR: join(home, "state"),
    OPENVIKING_PENDING_DIR: join(home, "pending"), OPENVIKING_HOOK_STATE_DIR: join(home, "hook-state"),
    OPENVIKING_CLI_CONFIG_FILE: configPath, OPENVIKING_CONFIG_FILE: join(directory, "ov.conf"),
    OPENVIKING_LOG_FILE: join(home, "logs", "fixture.log"), DSH_HOME: join(directory, "dsh"),
  };
  // The actual HOME is deliberately unchanged. Explicit official state paths,
  // an owned cwd and a child-only filesystem guard provide the isolation.
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENVIKING_") && key !== "DSH_HOME"));
  const child = fork(join(root, "test/fixtures/react19-route-runner.mjs"), [], { cwd: workspace, env: { ...childEnv, ...env }, stdio: ["ignore", "inherit", "inherit", "ipc"] });
  let nextId = 0;
  function message(type, id) {
    return new Promise((resolve, reject) => {
      const onMessage = value => {
        if (value.type === "error") { cleanup(); reject(new Error(value.message)); }
        else if (value.type === type && (id === undefined || value.id === id)) { cleanup(); resolve(value); }
      };
      const onExit = code => { cleanup(); reject(new Error(`React19 route child exited before ${type}: ${code}`)); };
      const cleanup = () => { child.off("message", onMessage); child.off("exit", onExit); child.off("error", reject); };
      child.on("message", onMessage); child.once("exit", onExit); child.once("error", reject);
    });
  }
  const ready = message("ready");
  child.send({ directory, workspace, configPath, preferencesPath, env, script: productionLoader ? loaderBootstrap : script, productionClient: productionLoader ? productionClient : undefined });
  const { url } = await ready;
  return { url, directory, workspace, env, configPath, original,
    inspect: async () => { const id = ++nextId; const result = message("snapshot", id); child.send({ type: "inspect", id }); return (await result).value; },
    close: async () => {
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.send({ type: "close" });
      const code = await exited;
      if ((await realpath(directory)) !== directory || !directory.startsWith(join(await realpath(tmpdir()), "ovm-react19-compat-"))) throw new Error("Unexpected React19 fixture cleanup target");
      await rm(directory, { recursive: true, force: true });
      expect(code).toBe(0);
    },
  };
}

for (const [width, productionLoader] of [[320, false], [1440, false], [1440, true]]) {
  test(`React19 ${productionLoader ? "production loader registered slots in StrictMode" : "existing standalone"} edits, acknowledges, saves and selects read-only at ${width}px without React warnings`, async ({ page }) => {
    const fixture = await startFixture(productionLoader);
    const errors = [];
    const puts = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (["warning", "error"].includes(message.type())) errors.push(message.text()); });
    page.on("request", request => { if (request.method() === "PUT") puts.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() }); });
    try {
      await page.setViewportSize({ width, height: 900 });
      await page.route(`${fixture.url}/plugins/**`, route => {
        const url = new URL(route.request().url()); url.searchParams.set("cwd", fixture.workspace);
        return route.continue({ url: url.href });
      });
      await page.goto(fixture.url);
      await expandCard(page);
      await expect(page.locator("html")).toHaveAttribute("data-react-version", "19.3.1");
      if (productionLoader) {
        await expect(page.locator("html")).toHaveAttribute("data-registered-slots", "plugins.bundle.config,conversation.input.left");
        await expect(page.locator("html")).toHaveAttribute("data-react-imports", "@deepseek-ai/dsh-client-ui-primitives,react,react/jsx-runtime");
      }
      await expect(card(page).getByLabel("Commit token threshold", { exact: true })).toHaveValue("200000");
      await expect(card(page).getByLabel("Idle commit delay (seconds)", { exact: true })).toHaveValue("600");
      await expect(page.getByRole("button", { name: "Toggle OpenViking memory for this session" })).toHaveAttribute("data-mode", "full");
      const initial = await fixture.inspect();
      expect(initial.requests.filter(request => request.method !== "GET")).toEqual([]);
      const cachePath = join(fixture.env.OPENVIKING_STATE_DIR, `ws-identity-${createHash("sha256").update(fixture.workspace).digest("hex").slice(0, 12)}.json`);
      expect(initial.cachePaths).toEqual([cachePath]);
      expect(initial.cacheIdentities.map(identity => ({ cwd: identity.cwd, root: identity.root }))).toEqual([{ cwd: fixture.workspace, root: fixture.workspace }]);
      expect(JSON.parse(await readFile(fixture.configPath, "utf8"))).toEqual(fixture.original);
      const save = card(page).getByRole("button", { name: "Save commit settings" });
      await card(page).getByLabel("Idle commit delay (seconds)", { exact: true }).fill("0");
      await card(page).getByLabel("Commit on compaction", { exact: true }).click();
      await page.getByRole("menuitem", { name: "Off (false)", exact: true }).click();
      await expect(save).toBeDisabled();
      await card(page).getByRole("checkbox", { name: "I understand the reload and final-commit risk" }).check();
      await save.click();
      await expect(card(page).getByRole("status")).toContainText("the official plugin confirmed a reload");
      expect((await fixture.inspect()).restarts).toBe(1);
      expect(puts).toEqual([{ path: "/plugins/dsh-openviking-manager/api/commit-tuning", body: {
        revision: expect.any(String), values: { commitTokenThreshold: 200000, commitIdleSeconds: 0, autoCommitOnCompact: false },
      } }]);
      const saved = { ...fixture.original, plugin: { ...fixture.original.plugin,
        dsh: { ...fixture.original.plugin.dsh, commitIdleSeconds: 0, autoCommitOnCompact: false } } };
      expect(JSON.parse(await readFile(fixture.configPath, "utf8"))).toEqual(saved);
      const pillToggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
      const pickMode = async (label) => {
        await pillToggle.click();
        await page.getByRole("menuitem", { name: label, exact: true }).click();
      };
      await pickMode("Read-only");
      await expect(pillToggle).toHaveAttribute("data-mode", "read-only");
      await expect(pillToggle).toBeEnabled();
      await expect(pillToggle).toHaveClass(/ovm-ovToggleReadOnly/);
      expect((await fixture.inspect()).modes["standalone-session"]).toBe("read-only");
      await page.reload();
      await expect(card(page).getByLabel("Idle commit delay (seconds)", { exact: true })).toHaveValue("0");
      await expect(page.getByRole("button", { name: "Toggle OpenViking memory for this session" })).toHaveAttribute("data-mode", "read-only");
      await pickMode("Off"); await expect(pillToggle).toHaveAttribute("data-mode", "off"); await expect(pillToggle).toBeEnabled();
      await pickMode("Read and write"); await expect(pillToggle).toHaveAttribute("data-mode", "full"); await expect(pillToggle).toBeEnabled();
      expect(puts.filter(put => put.path.endsWith("session-toggle")).map(put => put.body)).toEqual([
        { sessionId: "standalone-session", mode: "read-only" }, { sessionId: "standalone-session", mode: "off" }, { sessionId: "standalone-session", mode: "full" },
      ]);
      await page.screenshot({ path: join(dependencyDirectory, `react19-${productionLoader ? "loader" : "compat"}-${width}.png`), fullPage: true });
      const final = await fixture.inspect();
      expect(final.rejectedProbe).toBe(true); expect(final.homeUnchanged).toBe(true);
      expect(final.violations).toEqual([]);
      expect(final.stateDir).toBe(fixture.env.OPENVIKING_STATE_DIR);
      expect(final.requests.every(request => request.cwd === fixture.workspace)).toBe(true);
      expect(final.writes.length).toBeGreaterThan(0);
      expect(final.writes.filter(write => write.path !== fixture.directory && !write.path.startsWith(fixture.directory + "/"))).toEqual([]);
      await writeFile(join(dependencyDirectory, `react19-route-state-${productionLoader ? "loader" : "standalone"}-${width}.json`), JSON.stringify(final, null, 2));
      expect(errors).toEqual([]);
    } finally { await fixture.close(); }
  });
}

async function expandCard(page) {
  // The card mounts after its first GET, and its title follows the locale.
  const details = page.locator("section[aria-label='Capture and commit'] details, section[aria-label='捕获与提交'] details");
  try { await details.first().waitFor({ state: "attached", timeout: 10_000 }); } catch { return; }
  if (!(await details.first().evaluate((element) => element.open))) await details.first().locator("summary").click();
}

test("production loader requests the host React and JSX runtime, not the isolated test copy", async () => {
  const requests = [];
  let loaded;
  const client = await readFile(join(root, "lib/client.js"), "utf8");
  runInNewContext(client, { window: { __ModuleLoader__: { load: value => { loaded = value; } } } });
  expect(loaded.id).toBe("dsh-openviking-manager");
  loaded.factory(name => { requests.push(name); return {}; });
  expect(new Set(requests)).toEqual(new Set(["react", "react/jsx-runtime", "@deepseek-ai/dsh-client-ui-primitives"]));
  expect(client).not.toContain("react19-deps");
  expect(client).not.toContain("review-repros/react19");
});
