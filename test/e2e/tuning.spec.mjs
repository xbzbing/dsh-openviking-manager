import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { bindFixtureCwd, managerFixtureOptions } from "../fixtures/manager-env.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

async function startTuningFixture({ restartMemoryPlugin, initialConfig, env } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ov-tuning-e2e-"));
  const configPath = join(directory, "ovcli.conf");
  const base = { url: "http://127.0.0.1:8008", api_key: "keep-this-secret", account: "personal", user: "alice" };
  await writeFile(configPath, JSON.stringify({ ...base, ...initialConfig }, null, 2), { encoding: "utf8", mode: 0o600 });
  const script = await readFile(join(root, "lib", "standalone.js"));
  const api = await import(join(root, "lib", "manager-api.js"));
  const options = { ovcliPath: configPath, env: env ?? {}, preferencesPath: join(directory, "preferences.json") };
  if (restartMemoryPlugin) options.restartMemoryPlugin = restartMemoryPlugin;
  const routes = new Map(api.makeManagerRoutes(managerFixtureOptions(directory, options)).map((route) => [route.path, route.handler]));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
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

const tuningPanel = (page) => page.getByRole("region", { name: "Recall tuning" }).locator("details");

/** The panel starts collapsed like the recovery one; open it before touching the fields. */
async function expandTuning(page) {
  await tuningPanel(page).locator("summary").click();
}

test("recall tuning writes the official keys and reloads the plugin", async ({ page }) => {
  let restarts = 0;
  const fixture = await startTuningFixture({
    restartMemoryPlugin: async () => { restarts += 1; return { restarted: true, count: 1 }; },
    // Isolation, all three tuning defaults and the peer rule are already
    // pinned, so the only reload here comes from the save itself. The rule is
    // easy to forget and its first-load pin would make the count 2.
    initialConfig: {
      plugin: {
        recallPeerScope: "actor", scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000,
        peerSource: ["{git_remote}", "{git_root}", "{cwd}"],
      },
    },
  });
  try {
    await page.goto(fixture.url);
    await expect(page.getByRole("heading", { name: "Recall tuning" })).toBeVisible();
    // The panel is collapsed by default, like "Recover or initialize access".
    await expect(tuningPanel(page)).not.toHaveAttribute("open", "");
    await expandTuning(page);
    // A pinned key loads into its field; an untouched one keeps an empty box.
    // Every field spells out the effective value and the official default the
    // same way the commit card does.
    await expect(page.getByLabel("Recall score threshold")).toHaveValue("0.5");
    await expect(page.getByText("Official default: 0.5", { exact: true })).toBeVisible();
    await expect(page.getByText("Official default: 10", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Query expansion")).toHaveAttribute("data-value", "off");
    await expect(page.getByLabel("Excluded URIs")).toHaveValue("");
    // The request timeout is a pinned knob that loads its product default.
    await expect(page.getByLabel("Request timeout (ms)")).toHaveValue("15000");
    await expect(page.getByText("Official default: 0", { exact: true })).toBeVisible();
    await page.getByLabel("Recall score threshold").fill("0.62");
    await page.getByLabel("Maximum injected items").fill("6");
    await page.getByLabel("Query expansion").click();
    await page.getByRole("menuitem", { name: "Off", exact: true }).click();
    await page.getByLabel("Excluded URIs").fill("viking://user/xubingzhen/skills\nviking://resources\n");
    await page.getByLabel("Request timeout (ms)").fill("12000");
    await page.getByLabel("Recall search timeout (ms)").fill("2000");
    await page.getByRole("button", { name: "Save recall tuning" }).click();

    await expect(page.getByRole("status")).toContainText("The official memory plugin reloaded. The new setting is active.");
    await expect.poll(() => restarts).toBe(1);
    // A count that is still climbing would pass the poll above by landing on 1
    // first; the fixture's restart resolves immediately, so a late second
    // reload has landed by now.
    await page.waitForTimeout(600);
    expect(restarts).toBe(1);

    const stored = JSON.parse(await readFile(fixture.configPath, "utf8"));
    expect(stored.plugin.dsh.scoreThreshold).toBe(0.62);
    expect(stored.plugin.dsh.recallLimit).toBe(6);
    expect(stored.plugin.dsh.recallQueryExpansion).toBe("off");
    expect(stored.plugin.dsh.recallExcludeUris).toEqual(["viking://user/xubingzhen/skills", "viking://resources"]);
    expect(stored.plugin.dsh.timeoutMs).toBe(12000);
    expect(stored.plugin.dsh.recallContextTimeoutMs).toBe(2000);
    // The isolation switch and the credentials ride along untouched.
    expect(stored.plugin.recallPeerScope).toBe("actor");
    expect(stored.api_key).toBe("keep-this-secret");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Restart official memory plugin" })).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});

test("a fresh config is initialised to the plugin defaults on one reload", async ({ page }) => {
  let restarts = 0;
  const fixture = await startTuningFixture({
    restartMemoryPlugin: async () => { restarts += 1; return { restarted: true, count: 1 }; },
    // Isolation is pinned already, so only the two product defaults are left
    // to write — both in a single write, before a single reload.
    initialConfig: { plugin: { recallPeerScope: "actor" } },
  });
  try {
    await page.goto(fixture.url);
    await expandTuning(page);
    await expect(page.getByLabel("Recall score threshold")).toHaveValue("0.5");
    await expect(page.getByLabel("Query expansion")).toHaveAttribute("data-value", "off");
    await expect(page.getByLabel("Request timeout (ms)")).toHaveValue("15000");
    await expect.poll(() => restarts).toBe(1);
    await expect(page.getByRole("status")).toContainText("The official memory plugin reloaded. The new setting is active.");

    const stored = JSON.parse(await readFile(fixture.configPath, "utf8"));
    expect(stored.plugin.dsh.scoreThreshold).toBe(0.5);
    expect(stored.plugin.dsh.recallQueryExpansion).toBe("off");
    expect(stored.plugin.dsh.timeoutMs).toBe(15000);
    // Knobs without a product default stay untouched.
    expect(stored.plugin.dsh.recallLimit).toBe(undefined);
    expect(stored.plugin.dsh.recallExcludeUris).toBe(undefined);
    expect(stored.plugin.dsh.recallContextTimeoutMs).toBe(undefined);
    expect(stored.api_key).toBe("keep-this-secret");

    // The file now carries the keys, so the next load has nothing to write
    // and no further reload to ask for.
    await page.reload();
    await expect(page.getByLabel("Recall score threshold")).toHaveValue("0.5");
    await expect(page.getByLabel("Query expansion")).toHaveAttribute("data-value", "off");
    await expect(page.getByLabel("Request timeout (ms)")).toHaveValue("15000");
    await expect.poll(() => restarts).toBe(1);
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});

test("warnings stay reachable while the panel is collapsed", async ({ page }) => {
  const fixture = await startTuningFixture({
    restartMemoryPlugin: async () => ({ restarted: true, count: 1 }),
    initialConfig: { plugin: { recallPeerScope: "actor" } },
    env: { OPENVIKING_SCORE_THRESHOLD: "0.9" },
  });
  try {
    await page.goto(fixture.url);
    await expect(tuningPanel(page)).not.toHaveAttribute("open", "");
    // The env-override warning sits outside the fold and the reload outcome
    // is the status line — both readable without opening the panel.
    await expect(page.getByRole("alert").filter({ hasText: "OPENVIKING_SCORE_THRESHOLD" })).toBeVisible();
    await expect(page.getByRole("status")).toContainText("The official memory plugin reloaded. The new setting is active.");
    await expect(page.getByRole("button", { name: "Restart official memory plugin" })).toHaveCount(0);

    // The first-load initialisation still ran with the panel closed.
    const stored = JSON.parse(await readFile(fixture.configPath, "utf8"));
    expect(stored.plugin.dsh.recallQueryExpansion).toBe("off");
    expect(stored.plugin.recallPeerScope).toBe("actor");
  } finally {
    await fixture.close();
  }
});

test("clearing a field restores that knob's default: the product one, or the official one", async ({ page }) => {
  let restarts = 0;
  const fixture = await startTuningFixture({
    restartMemoryPlugin: async () => { restarts += 1; return { restarted: true, count: 1 }; },
    initialConfig: {
      plugin: {
        recallPeerScope: "actor",
        scoreThreshold: 0.62,
        recallLimit: 6,
        recallQueryExpansion: "off",
        recallExcludeUris: ["viking://user/xubingzhen/skills"],
        timeoutMs: 12000,
        recallContextTimeoutMs: 2000,
        // Pinned so the first-load pass does not reload before the action under
        // test; the peer rule is a product default like the knobs above.
        peerSource: ["{git_remote}", "{git_root}", "{cwd}"],
      },
    },
  });
  try {
    await page.goto(fixture.url);
    await expandTuning(page);
    // A configured key loads into its field instead of the placeholder.
    await expect(page.getByLabel("Recall score threshold")).toHaveValue("0.62");
    await expect(page.getByLabel("Maximum injected items")).toHaveValue("6");
    await expect(page.getByLabel("Query expansion")).toHaveAttribute("data-value", "off");
    await expect(page.getByLabel("Excluded URIs")).toHaveValue("viking://user/xubingzhen/skills");
    await expect(page.getByLabel("Request timeout (ms)")).toHaveValue("12000");
    await expect(page.getByLabel("Recall search timeout (ms)")).toHaveValue("2000");

    await page.getByLabel("Recall score threshold").fill("");
    await page.getByLabel("Maximum injected items").fill("");
    await page.getByLabel("Query expansion").click();
    await page.getByRole("menuitem", { name: "Automatic", exact: true }).click();
    await page.getByLabel("Excluded URIs").fill("");
    await page.getByLabel("Request timeout (ms)").fill("");
    await page.getByLabel("Recall search timeout (ms)").fill("");
    await page.getByRole("button", { name: "Save recall tuning" }).click();

    await expect(page.getByRole("status")).toContainText("The official memory plugin reloaded. The new setting is active.");
    await expect.poll(() => restarts).toBe(1);

    const stored = JSON.parse(await readFile(fixture.configPath, "utf8"));
    // The pinned knob comes back as the product default rather than absent —
    // otherwise the next load would write it right back.
    expect(stored.plugin.dsh.scoreThreshold).toBe(0.5);
    // "Automatic" is an explicit choice and is written, so it survives a reload.
    expect(stored.plugin.dsh.recallQueryExpansion).toBe("auto");
    // The request timeout is pinned too: clearing it restores 15000, not absent.
    expect(stored.plugin.dsh.timeoutMs).toBe(15000);
    // Knobs without a product default fall back to the official one: no key.
    expect(stored.plugin.dsh.recallLimit).toBe(undefined);
    expect(stored.plugin.dsh.recallExcludeUris).toBe(undefined);
    expect(stored.plugin.dsh.recallContextTimeoutMs).toBe(undefined);
    expect(stored.plugin.recallPeerScope).toBe("actor");
    await expect(page.getByLabel("Recall score threshold")).toHaveValue("0.5");
    await expect(page.getByLabel("Request timeout (ms)")).toHaveValue("15000");
  } finally {
    await fixture.close();
  }
});

test("an env-configured knob is read-only and warns about the override", async ({ page }) => {
  const fixture = await startTuningFixture({
    restartMemoryPlugin: async () => ({ restarted: true, count: 1 }),
    initialConfig: { plugin: { recallPeerScope: "actor" } },
    env: { OPENVIKING_SCORE_THRESHOLD: "0.9" },
  });
  try {
    await page.goto(fixture.url);
    await expandTuning(page);
    const threshold = page.getByLabel("Recall score threshold");
    await expect(threshold).toHaveValue("0.9");
    expect(await threshold.isDisabled()).toBe(true);
    await expect(page.getByRole("alert").filter({ hasText: "OPENVIKING_SCORE_THRESHOLD" })).toBeVisible();
    // Only the overridden field locks; the rest of the form stays editable,
    // and the pinned expansion is initialised as usual.
    await expect(page.getByLabel("Maximum injected items")).toBeEnabled();
    await expect(page.getByLabel("Query expansion")).toHaveAttribute("data-value", "off");
  } finally {
    await fixture.close();
  }
});

test("renders the recall tuning section in Simplified Chinese", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "language", { configurable: true, value: "zh-CN" });
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["zh-CN", "zh"] });
  });
  const fixture = await startTuningFixture({
    restartMemoryPlugin: async () => ({ restarted: true, count: 1 }),
    initialConfig: { plugin: { recallPeerScope: "actor" } },
  });
  try {
    await page.goto(fixture.url);
    await expect(page.getByRole("heading", { name: "召回调优" })).toBeVisible();
    const chinesePanel = page.locator("details.ovm-tuning", { has: page.getByRole("heading", { name: "召回调优" }) });
    await expect(chinesePanel).not.toHaveAttribute("open", "");
    await chinesePanel.locator("summary").click();
    await expect(page.getByLabel("召回分数阈值")).toHaveAttribute("placeholder", "继承其他层（留空）");
    await expect(page.getByLabel("单次注入条数上限")).toHaveAttribute("placeholder", "继承其他层（留空）");
    await expect(page.getByLabel("召回分数阈值")).toHaveValue("0.5");
    await expect(page.getByLabel("排除的 URI")).toBeVisible();
    await expect(page.getByRole("button", { name: "保存召回调优" })).toBeVisible();
  } finally {
    await fixture.close();
  }
});


test("an unrelated save never copies an env-overridden value into plugin.dsh", async ({ page }) => {
  let restarts = 0;
  const fixture = await startTuningFixture({
    restartMemoryPlugin: async () => { restarts += 1; return { restarted: true, count: 1 }; },
    initialConfig: {
      plugin: {
        recallPeerScope: "actor",
        recallQueryExpansion: "off",
        timeoutMs: 15000,
        peerSource: ["{git_remote}", "{git_root}", "{cwd}"],
      },
    },
    env: { OPENVIKING_SCORE_THRESHOLD: "0.9" },
  });
  try {
    await page.goto(fixture.url);
    await expandTuning(page);
    await expect(page.getByLabel("Recall score threshold")).toHaveValue("0.9");
    await expect(page.getByLabel("Recall score threshold")).toBeDisabled();

    // Only the edited knob is submitted. The env value is effective for the
    // process but must not become a file value for the next one.
    await page.getByLabel("Maximum injected items").fill("6");
    await page.getByRole("button", { name: "Save recall tuning" }).click();
    await expect.poll(() => restarts).toBe(1);

    const stored = JSON.parse(await readFile(fixture.configPath, "utf8"));
    expect(stored.plugin.dsh.recallLimit).toBe(6);
    expect(stored.plugin.dsh.scoreThreshold).toBe(undefined);
  } finally {
    await fixture.close();
  }
});

test("warns that saving these keys reloads the plugin until the draft is saved", async ({ page }) => {
  const fixture = await startTuningFixture({
    restartMemoryPlugin: async () => ({ restarted: true, count: 1 }),
    // Every product default is already pinned, so a clean draft writes nothing
    // and the only reload in this test comes from the save under test.
    initialConfig: {
      plugin: {
        recallPeerScope: "actor", scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000,
        peerSource: ["{git_remote}", "{git_root}", "{cwd}"],
      },
    },
  });
  try {
    await page.goto(fixture.url);
    await expandTuning(page);
    const notice = page.getByText(/Saving these keys reloads the official memory plugin/);
    // Nothing to save: the card does not warn about a reload it will not do.
    await expect(notice).toHaveCount(0);

    await page.getByLabel("Maximum injected items").fill("6");
    await expect(notice).toBeVisible();

    await page.getByRole("button", { name: "Save recall tuning" }).click();
    await expect(page.getByRole("status")).toContainText("The official memory plugin reloaded. The new setting is active.");
    // The saved view clears the draft, so the reminder disappears with it.
    await expect(notice).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});
