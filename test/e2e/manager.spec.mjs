import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { bindFixtureCwd, managerFixtureOptions } from "../fixtures/manager-env.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

/** The pill's accessible reason: aria-describedby resolves to a visually
 * hidden copy of the same hint the styled bubble shows. */
async function describedReason(toggle) {
  return toggle.evaluate((element) => {
    const id = element.getAttribute("aria-describedby");
    return id ? document.getElementById(id)?.textContent ?? "" : "";
  });
}

const pill = (page) => page.getByRole("button", { name: "Toggle OpenViking memory for this session" });

/** One control: the pill opens the platform mode menu and a row is the only
 * thing that writes. Picking the mode already in effect sends nothing. */
async function chooseMode(page, label) {
  await pill(page).click();
  await page.getByRole("menuitem", { name: label, exact: true }).click();
}

async function startManagerFixture({
  openVikingUrl = "http://127.0.0.1:8008",
  sessionToggleGetDelayMs = 0,
  beforeSessionToggleGet,
  beforePreferencesWrite,
  showInputToggle,
  sessionGateStatus = () => ({ available: true, kind: "flow" }),
  restartMemoryPlugin,
  initialPlugin = {},
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ov-manager-e2e-"));
  const configPath = join(directory, "ovcli.conf");
  // Pre-seeded so first-load initialisation writes nothing: see probe.spec.mjs.
  await writeFile(configPath, JSON.stringify({
    url: openVikingUrl,
    api_key: "keep-this-secret",
    account: "personal",
    user: "alice",
    plugin: { dsh: { recallPeerScope: "actor", scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000, ...initialPlugin } },
  }), "utf8");
  const preferencesPath = join(directory, "preferences.json");
  if (showInputToggle !== undefined) await writeFile(preferencesPath, JSON.stringify({ showInputToggle }), "utf8");
  const script = await readFile(join(root, "lib", "standalone.js"));
  const api = await import(join(root, "lib", "manager-api.js"));
  const routeOptions = { ovcliPath: configPath, preferencesPath, sessionGateStatus };
  if (restartMemoryPlugin) routeOptions.restartMemoryPlugin = restartMemoryPlugin;
  const routes = new Map(api.makeManagerRoutes(managerFixtureOptions(directory, routeOptions)).map((route) => [route.path, route.handler]));
  let preferenceWrites = 0;
  const server = createServer(async (req, res) => {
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
    if (handler) {
      if (url.pathname.endsWith("/ui-preferences") && req.method === "PUT") {
        preferenceWrites += 1;
        if (beforePreferencesWrite) await beforePreferencesWrite(preferenceWrites);
      }
      if (url.pathname.endsWith("/session-toggle") && req.method === "GET" && beforeSessionToggleGet) {
        await beforeSessionToggleGet();
      }
      if (url.pathname.endsWith("/session-toggle") && req.method === "GET" && sessionToggleGetDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, sessionToggleGetDelayMs));
      }
      return handler(req, res);
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    configPath,
    preferencesPath,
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

test("imports existing configuration, keeps a masked key, and saves changed account data", async ({ page }) => {
  const fixture = await startManagerFixture();
  try {
    await page.goto(fixture.url);
    await expect(page.getByRole("heading", { name: "Connect your memory workspace" })).toBeVisible();
    await expect(page.getByLabel("OpenViking endpoint")).toHaveValue("http://127.0.0.1:8008");
    await expect(page.getByLabel("New user key (optional)")).toHaveAttribute("placeholder", /ke…ret/);
    await expect(page.locator("body")).not.toContainText("keep-this-secret");

    await page.getByRole("textbox", { name: "Account", exact: true }).fill("personal-v2");
    await page.getByRole("button", { name: "Save configuration" }).click();
    await expect(page.getByRole("status")).toContainText("Configuration saved");

    const stored = JSON.parse(await readFile(fixture.configPath, "utf8"));
    expect(stored).toMatchObject({ url: "http://127.0.0.1:8008", account: "personal-v2", user: "alice", api_key: "keep-this-secret" });
  } finally {
    await fixture.close();
  }
});

test("rejects an invalid endpoint without overwriting configuration", async ({ page }) => {
  const fixture = await startManagerFixture();
  try {
    await page.goto(fixture.url);
    await page.getByLabel("OpenViking endpoint").fill("not-a-url");
    await page.getByRole("button", { name: "Save configuration" }).click();
    await expect(page.getByRole("status")).toContainText("absolute http(s) URL");
    const stored = JSON.parse(await readFile(fixture.configPath, "utf8"));
    expect(stored.url).toBe("http://127.0.0.1:8008");
  } finally {
    await fixture.close();
  }
});

test("keeps recovery access controls collapsed until requested", async ({ page }) => {
  const fixture = await startManagerFixture();
  try {
    await page.goto(fixture.url);
    const recovery = page.locator("details.ovm-recovery");
    await expect(recovery).not.toHaveAttribute("open", "");
    await expect(page.getByLabel("Temporary root API key")).not.toBeVisible();

    await recovery.locator("summary").click();

    await expect(recovery).toHaveAttribute("open", "");
    await expect(page.getByLabel("Temporary root API key")).toBeVisible();
  } finally {
    await fixture.close();
  }
});

test("shows the plugin version tag and GitHub repository with a manual update check", async ({ page }) => {
  const fixture = await startManagerFixture();
  try {
    await page.goto(fixture.url);
    // Version tag sits next to the page title.
    await expect(page.locator(".ovm-versionTag")).toHaveText(/^v\d+\.\d+\.\d+/);
    const about = page.locator("aside.ovm-about");
    // Repository link shows a short label and exposes the full URL on hover.
    const repoLink = about.getByRole("link", { name: "Open on GitHub" });
    await expect(repoLink).toHaveAttribute("href", "https://github.com/xbzbing/dsh-openviking-manager");
    await expect(repoLink).toHaveAttribute("title", "https://github.com/xbzbing/dsh-openviking-manager");
    // The check is manual: no update status until the button is pressed.
    await expect(about.getByRole("status")).toHaveCount(0);
    await expect(about.getByRole("button", { name: "Check for updates" })).toBeVisible();
  } finally {
    await fixture.close();
  }
});

test("keeps the toggle unavailable while its initial state read is pending", async ({ page }) => {
  let releaseGet;
  let observedGet;
  const pendingGet = new Promise(resolve => { releaseGet = resolve; });
  const getStarted = new Promise(resolve => { observedGet = resolve; });
  const fixture = await startManagerFixture({
    showInputToggle: true,
    beforeSessionToggleGet: () => { observedGet(); return pendingGet; },
  });
  try {
    await page.goto(fixture.url);
    // Keep the actual GET pending until its unconfirmed state is asserted;
    // a fixed delay can expire before the browser/test gets CPU time.
    await getStarted;
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    await expect(toggle).toHaveAttribute("aria-disabled", "true");
    await expect(toggle).toHaveAttribute("data-mode", "unknown");
    await expect(toggle).not.toHaveClass(/ovm-ovToggleOff/);
    releaseGet();
    await expect(toggle).toHaveAttribute("aria-disabled", "false");
    await expect(toggle).toHaveAttribute("data-mode", "full");

    await chooseMode(page, "Off");

    await expect(toggle).toHaveAttribute("data-mode", "off");
  } finally {
    releaseGet();
    await fixture.close();
  }
});

test("disables an unavailable session gate without claiming the stored off state succeeded", async ({ page }) => {
  let available = true;
  const fixture = await startManagerFixture({
    showInputToggle: true,
    sessionGateStatus: () => available
      ? { available: true, kind: "flow" }
      : { available: false, kind: "unavailable", reason: "adapter-unavailable" },
  });
  try {
    const pin = await fetch(`${fixture.url}/plugins/dsh-openviking-manager/api/session-toggle`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "standalone-session", enabled: false }),
    });
    expect(pin.ok).toBe(true);
    available = false;
    await page.goto(fixture.url);
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    await expect(toggle).toHaveAttribute("aria-busy", "false");
    await expect(toggle).toHaveAttribute("aria-disabled", "true");
    await expect(toggle).toHaveAttribute("data-mode", "unknown");
    await expect(toggle).not.toHaveClass(/ovm-ovToggleOff/);
    expect(await describedReason(toggle)).toMatch(/unavailable/);
    await expect(toggle).toHaveAttribute("data-ovm-tip", /cannot confirm/);
    await expect(toggle).not.toHaveAttribute("title");
    const state = await page.request.get(`${fixture.url}/plugins/dsh-openviking-manager/api/session-toggle?sessionId=standalone-session`);
    expect(await state.json()).toMatchObject({ ok: true, value: { enabled: false, available: false, reason: "adapter-unavailable" } });
    await page.setViewportSize({ width: 320, height: 820 });
    await expect(toggle).toBeVisible();
    expect(await describedReason(toggle)).toMatch(/unavailable/);
    await expect(toggle.locator(".ovm-ovToggleDot")).toBeVisible();
    // An unavailable pill stays focusable so keyboard users reach the reason,
    // but activation still cannot submit a write.
    let writes = 0;
    page.on("request", (request) => {
      if (request.url().includes("/session-toggle") && request.method() === "PUT") writes++;
    });
    await toggle.focus();
    expect(await toggle.evaluate((element) => element === document.activeElement)).toBe(true);
    await expect(toggle).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    await page.waitForTimeout(100);
    expect(writes).toBe(0);
  } finally {
    await fixture.close();
  }
});

test("keeps the last confirmed state while a PUT is pending and never shows off after a gate 409", async ({ page }) => {
  let available = true;
  const fixture = await startManagerFixture({
    showInputToggle: true,
    sessionGateStatus: () => available
      ? { available: true, kind: "flow" }
      : { available: false, kind: "unavailable", reason: "adapter-unavailable" },
  });
  let releasePut;
  const pendingPut = new Promise((resolve) => { releasePut = resolve; });
  try {
    await page.request.put(`${fixture.url}/plugins/dsh-openviking-manager/api/session-toggle`, {
      data: { sessionId: "standalone-session", enabled: true },
    });
    await page.route("**/session-toggle", async (route) => {
      if (route.request().method() === "PUT") await pendingPut;
      await route.continue();
    });
    await page.goto(fixture.url);
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    await expect(toggle).toHaveAttribute("aria-disabled", "false");
    await expect(toggle).toHaveAttribute("data-mode", "full");
    available = false;
    const rejected = page.waitForResponse((response) => response.url().endsWith("/session-toggle") && response.request().method() === "PUT");
    await chooseMode(page, "Off");
    await expect(toggle).toHaveAttribute("aria-busy", "true");
    await expect(toggle).toHaveAttribute("data-mode", "full");
    await expect(toggle).not.toHaveClass(/ovm-ovToggleOff/);
    // Refocusing during this write must not replace it with a state read.
    let readsDuringPut = 0;
    page.on("request", (request) => {
      if (request.url().includes("/session-toggle?") && request.method() === "GET") readsDuringPut++;
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    releasePut();
    const response = await rejected;
    expect(response.status()).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: "session-gate-unavailable", value: { enabled: true, available: false } });
    await expect(toggle).toHaveAttribute("aria-busy", "false");
    await expect(toggle).toHaveAttribute("aria-disabled", "true");
    await expect(toggle).toHaveAttribute("data-mode", "unknown");
    await expect(toggle).not.toHaveClass(/ovm-ovToggleOff/);
    expect(await describedReason(toggle)).toMatch(/unavailable/);
    expect(readsDuringPut).toBe(0);
  } finally {
    releasePut();
    await fixture.close();
  }
});

test("a transport failure during a write stays retryable instead of becoming unavailable", async ({ page }) => {
  const fixture = await startManagerFixture({ showInputToggle: true });
  try {
    await page.goto(fixture.url);
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    await expect(toggle).toHaveAttribute("aria-disabled", "false");
    await expect(toggle).toHaveAttribute("data-mode", "full");
    await page.route("**/session-toggle", (route) => route.request().method() === "PUT"
      ? route.fulfill({ status: 500, contentType: "text/html", body: "<html>upstream boom</html>" })
      : route.continue());
    await chooseMode(page, "Off");
    await expect(toggle).toHaveAttribute("aria-busy", "false");
    // A transient 500 must not disable the pill or claim the gate is gone.
    await expect(toggle).toHaveAttribute("aria-disabled", "false");
    await expect(toggle).toHaveAttribute("data-mode", "full");
    await expect(toggle).toHaveAttribute("data-ovm-tip", /Unable to update/);
    expect(await describedReason(toggle)).toMatch(/Unable to update/);
    await expect(page.locator("body")).not.toContainText("upstream boom");
    // The same pill retries and confirms the real state again.
    await page.unroute("**/session-toggle");
    await chooseMode(page, "Off");
    await expect(toggle).toHaveAttribute("aria-busy", "false");
    await expect(toggle).toHaveAttribute("data-mode", "off");
    await expect(toggle).toHaveAttribute("data-ovm-tip", /is off/);
  } finally {
    await fixture.close();
  }
});

test("a transient read failure says it could not read instead of claiming the gate is gone", async ({ page }) => {
  const fixture = await startManagerFixture({ showInputToggle: true });
  try {
    // Session state is process-wide: seed the state this assertion depends on
    // instead of inheriting whatever an earlier test left behind.
    const seed = await page.request.put(`${fixture.url}/plugins/dsh-openviking-manager/api/session-toggle`, {
      data: { sessionId: "standalone-session", enabled: true },
    });
    expect(seed.ok()).toBe(true);
    await page.route("**/session-toggle?*", (route) => route.fulfill({
      status: 500, contentType: "text/html", body: "<html>read boom</html>",
    }));
    await page.goto(fixture.url);
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    await expect(toggle).toHaveAttribute("aria-busy", "false");
    await expect(toggle).toHaveAttribute("aria-disabled", "true");
    await expect(toggle).toHaveAttribute("data-mode", "unknown");
    expect(await describedReason(toggle)).toMatch(/Could not read/);
    expect(await describedReason(toggle)).not.toMatch(/unavailable/);
    await expect(toggle).toHaveAttribute("data-ovm-tip", /Could not read/);
    await expect(page.locator("body")).not.toContainText("read boom");
    // A later read (focus) replaces the failure with the confirmed state.
    await page.unroute("**/session-toggle?*");
    const focusRead = page.waitForRequest((request) => request.method() === "GET" && request.url().includes("session-toggle?sessionId="));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await focusRead;
    await expect(toggle).toHaveAttribute("aria-disabled", "false");
    await expect(toggle).toHaveAttribute("data-mode", "full");
    await expect(toggle).toHaveAttribute("data-ovm-tip", /is on/);
  } finally {
    await fixture.close();
  }
});

for (const [label, available] of [["missing", undefined], ["string", "true"], ["number", 1], ["null", null]]) {
  test(`treats ${label} available data as unavailable and does not expose the server error`, async ({ page }) => {
    const fixture = await startManagerFixture({ showInputToggle: true });
    try {
      await page.route("**/session-toggle?*", (route) => route.fulfill({
        json: { ok: true, value: { sessionId: "standalone-session", enabled: false, available }, error: "private diagnostic: keep-this-secret" },
      }));
      await page.goto(fixture.url);
      const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
      await expect(toggle).toHaveAttribute("aria-busy", "false");
      await expect(toggle).toHaveAttribute("aria-disabled", "true");
      await expect(toggle).toHaveAttribute("data-mode", "unknown");
      await expect(toggle).not.toHaveClass(/ovm-ovToggleOff/);
      expect(await describedReason(toggle)).toMatch(/unavailable/);
      await expect(toggle).not.toHaveAttribute("data-ovm-tip", /private diagnostic|keep-this-secret/);
      expect(await describedReason(toggle)).not.toMatch(/private diagnostic|keep-this-secret/);
      await expect(page.locator("body")).not.toContainText("private diagnostic");
    } finally {
      await fixture.close();
    }
  });
}

test("explains an unavailable gate in Chinese without claiming memory is off", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "language", { configurable: true, value: "zh-CN" });
  });
  const fixture = await startManagerFixture({
    showInputToggle: true,
    sessionGateStatus: () => ({ available: false, kind: "unavailable", reason: "adapter-unavailable" }),
  });
  try {
    await page.goto(fixture.url);
    const toggle = page.getByRole("button", { name: "切换本会话的 OpenViking 记忆开关" });
    await expect(toggle).toHaveAttribute("aria-busy", "false");
    await expect(toggle).toHaveAttribute("aria-disabled", "true");
    await expect(toggle).toHaveAttribute("data-mode", "unknown");
    expect(await describedReason(toggle)).toMatch(/开关不可用，无法确认记忆模式/);
    await expect(toggle).toHaveAttribute("data-ovm-tip", /开关不可用/);
  } finally {
    await fixture.close();
  }
});

test("rechecks availability on window focus and visibility, then confirms the current session state", async ({ page }) => {
  let available = false;
  const fixture = await startManagerFixture({
    showInputToggle: true,
    sessionGateStatus: () => available
      ? { available: true, kind: "flow" }
      : { available: false, kind: "unavailable", reason: "adapter-unavailable" },
  });
  try {
    await page.goto(fixture.url);
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    await expect(toggle).toHaveAttribute("aria-busy", "false");
    await expect(toggle).toHaveAttribute("aria-disabled", "true");
    available = true;
    await page.request.put(`${fixture.url}/plugins/dsh-openviking-manager/api/session-toggle`, {
      data: { sessionId: "standalone-session", enabled: true },
    });
    await page.request.put(`${fixture.url}/plugins/dsh-openviking-manager/api/session-toggle`, {
      data: { sessionId: "another-session", enabled: false },
    });
    const focusRead = page.waitForRequest((request) => request.method() === "GET" && request.url().includes("session-toggle?sessionId=standalone-session"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await focusRead;
    await expect(toggle).toHaveAttribute("aria-disabled", "false");
    await expect(toggle).toHaveAttribute("data-mode", "full");
    // Recovered pills remain keyboard-operable: Space opens the mode menu and
    // a row applies the choice, so the keyboard path never skips the menu.
    await toggle.focus();
    await page.keyboard.press("Space");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.getByRole("menuitem", { name: "Off", exact: true }).click();
    await expect(toggle).toHaveAttribute("data-mode", "off");
    available = false;
    const visibilityRead = page.waitForRequest((request) => request.method() === "GET" && request.url().includes("/session-toggle?"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await visibilityRead;
    await expect(toggle).toHaveAttribute("aria-busy", "false");
    await expect(toggle).toHaveAttribute("aria-disabled", "true");
    await expect(toggle).toHaveAttribute("data-mode", "unknown");
    await expect(toggle).not.toHaveClass(/ovm-ovToggleOff/);
  } finally {
    await fixture.close();
  }
});

test("shows the session state as a color marker with the detail on hover", async ({ page }) => {
  const fixture = await startManagerFixture({ showInputToggle: true });
  try {
    // The toggle state lives in process memory, so earlier tests in this worker
    // may already have flipped this session; pin it before the page reads it.
    const pin = await fetch(`${fixture.url}/plugins/dsh-openviking-manager/api/session-toggle`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "standalone-session", enabled: true }),
    });
    expect(pin.ok).toBe(true);

    await page.goto(fixture.url);
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    const dotColor = () => toggle.locator(".ovm-ovToggleDot").evaluate((element) => getComputedStyle(element).backgroundColor);
    const tooltip = () => toggle.evaluate((element) => {
      const style = getComputedStyle(element, "::after");
      return { content: style.content, opacity: style.opacity };
    });

    // One pill names the plugin; the dot is the only visual signal for the
    // mode, which the menu and the described hint name in words.
    await expect(toggle.locator(".ovm-ovToggleLabel")).toHaveText("OpenViking");
    await expect(toggle.locator(".ovm-ovToggleModeLabel")).toHaveCount(0);
    await expect(toggle).toHaveAttribute("data-mode", "full");
    // Same 28px line as the platform composer chips (permission selector,
    // workspace chip); otherwise the pill looks smaller than its neighbours.
    expect(await toggle.evaluate((element) => getComputedStyle(element).height)).toBe("28px");
    expect(await dotColor()).toBe("rgb(31, 138, 112)");
    expect((await tooltip()).opacity).toBe("0");

    await toggle.hover();
    await expect.poll(async () => (await tooltip()).opacity).toBe("1");
    expect((await tooltip()).content).toContain("OpenViking memory is on for this session");

    await chooseMode(page, "Off");
    await expect(toggle).toHaveAttribute("data-mode", "off");
    await expect(toggle).toHaveClass(/ovm-ovToggleOff/);
    expect(await dotColor()).toBe("rgb(154, 165, 177)");
    // Off is a short dash, not a smaller grey circle: shape alone tells the
    // three modes apart, so the marker is not colour-only.
    expect(await toggle.locator(".ovm-ovToggleDot").evaluate((element) => {
      const style = getComputedStyle(element);
      return { width: style.width, height: style.height, radius: style.borderTopLeftRadius };
    })).toEqual({ width: "7px", height: "2px", radius: "1px" });
    await toggle.hover();
    await expect.poll(async () => (await tooltip()).content).toContain("OpenViking memory is off for this session");
  } finally {
    await fixture.close();
  }
});

test("collapses the toggle to a dot when the screen or the composer row gets narrow", async ({ page }) => {
  const fixture = await startManagerFixture({ showInputToggle: true });
  try {
    await page.goto(fixture.url);
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    const label = toggle.locator(".ovm-ovToggleLabel");
    const dot = toggle.locator(".ovm-ovToggleDot");
    const chevron = toggle.locator(".ovm-ovToggleChevron");

    await expect(label).toBeVisible();
    await expect(chevron).toBeVisible();
    const fullWidth = (await toggle.boundingBox())?.width ?? 0;

    // Narrow window: the word is dropped and only the state dot stays.
    await page.setViewportSize({ width: 420, height: 820 });
    await expect(label).toBeHidden();
    await expect(chevron).toBeHidden();
    await expect(dot).toBeVisible();
    expect(Math.round((await toggle.boundingBox())?.width ?? 0)).toBe(28);

    // A wide window brings the word back.
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(label).toBeVisible();
    await expect(chevron).toBeVisible();

    // A squeezed size container (the composer row narrowed by open sidebars)
    // collapses the pill without any change to the window size.
    await page.addStyleTag({ content: "#root{container-type:inline-size}" });
    const root = page.locator("#root");
    await root.evaluate((element) => { element.style.width = "380px"; });
    await expect(label).toBeHidden();
    await expect(chevron).toBeHidden();
    await expect(dot).toBeVisible();
    expect((await toggle.boundingBox())?.width ?? 0).toBeLessThan(fullWidth);

    await root.evaluate((element) => { element.style.width = "900px"; });
    await expect(label).toBeVisible();
    await expect(chevron).toBeVisible();
  } finally {
    await fixture.close();
  }
});

test("off mode is a short dash, not a label, in a compact composer pill", async ({ page }) => {
  const fixture = await startManagerFixture({ showInputToggle: true });
  await page.route("**/session-toggle**", route => route.fulfill({ json: { ok: true, value: {
    sessionId: "standalone-session", enabled: false, available: true, mode: "off", canRead: false, canWrite: false,
  } } }));
  try {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(fixture.url);
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    const dot = toggle.locator(".ovm-ovToggleDot");
    // The mode is styling only: a short bar, never "Off" text.
    await expect(toggle).toHaveAttribute("data-mode", "off");
    await expect(toggle).not.toContainText("Off");
    expect(await dot.evaluate(element => {
      const style = getComputedStyle(element);
      return { height: style.height, radius: style.borderTopLeftRadius };
    })).toEqual({ height: "2px", radius: "1px" });
    await expect(toggle).toHaveAccessibleDescription(/off.*reading off/i);
    await page.addStyleTag({ content: "#root{container-type:inline-size;width:380px}" });
    await expect(toggle.locator(".ovm-ovToggleLabel")).toBeHidden();
    expect(Math.round((await toggle.boundingBox()).width)).toBe(28);
    await page.locator("#root").evaluate(element => { element.style.width = "900px"; });
    await expect(toggle.locator(".ovm-ovToggleLabel")).toBeVisible();
  } finally { await fixture.close(); }
});

test("portals the session menu out of a clipped composer container", async ({ page }) => {
  const fixture = await startManagerFixture({ showInputToggle: true });
  await page.route("**/session-toggle**", route => route.fulfill({ json: { ok: true, value: {
    sessionId: "standalone-session", enabled: true, available: true, mode: "full", canRead: true, canWrite: true,
  } } }));
  try {
    await page.goto(fixture.url);
    // The composer row uses layout containment and the slot contract requires
    // fixed overlays to portal to the document body.
    await page.addStyleTag({ content: "#root{position:relative;height:52px;overflow:hidden}" });
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    await toggle.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    expect(await menu.evaluate((element) => element.parentElement === document.body && element.closest("#root") === null)).toBe(true);
    await page.getByRole("menuitem", { name: "Off", exact: true }).click();
    await expect(menu).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});


test("opens the session menu upward at its natural height near the bottom of the viewport", async ({ page }) => {
  const fixture = await startManagerFixture({ showInputToggle: true });
  await page.route("**/session-toggle**", route => route.fulfill({ json: { ok: true, value: {
    sessionId: "standalone-session", enabled: true, available: true, mode: "full", canRead: true, canWrite: true,
  } } }));
  try {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(fixture.url);
    // Pin the composer pill to the bottom edge so the menu must open upward,
    // as it does in the real composer.
    await page.addStyleTag({ content: ".ovm-standaloneToggle{position:fixed;left:0;right:0;bottom:0;background:var(--dsw-alias-bg-layer-2,#fff)}" });
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    const anchor = await toggle.boundingBox();
    expect(anchor).not.toBeNull();
    await toggle.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    const box = await menu.boundingBox();
    expect(box).not.toBeNull();
    // The list keeps its content height and sits just above the trigger; a
    // leftover top:0 together with bottom would stretch it to the viewport.
    expect(box.height).toBeLessThan(200);
    expect(box.y + box.height).toBeLessThanOrEqual(anchor.y);
    expect(anchor.y - (box.y + box.height)).toBeLessThan(12);
  } finally {
    await fixture.close();
  }
});

test("hides the composer pill by default and shows it once the setting turns it on", async ({ page }) => {
  const fixture = await startManagerFixture();
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Composer pill" });
    const hide = card.getByRole("tab", { name: "Hide" });
    const show = card.getByRole("tab", { name: "Show" });
    // The card sits between the connection form and project isolation.
    const topOf = (name) => page.getByRole("region", { name }).evaluate((element) => element.getBoundingClientRect().top);
    expect(await topOf("Composer pill")).toBeLessThan(await topOf("Project memory isolation"));

    await expect(hide).toHaveAttribute("aria-selected", "true");
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    await expect(toggle).toHaveCount(0);

    await show.click();
    await expect(card.getByRole("status")).toHaveText("Composer pill setting saved.");
    await expect(show).toHaveAttribute("aria-selected", "true");
    // The pill follows the saved value on the same page, without a reload.
    await expect(toggle).toBeVisible();
    expect(JSON.parse(await readFile(fixture.preferencesPath, "utf8"))).toEqual({ showInputToggle: true });

    // The stored value survives a reload.
    await page.reload();
    await expect(toggle).toBeVisible();
    await expect(page.getByRole("region", { name: "Composer pill" }).getByRole("tab", { name: "Show" })).toHaveAttribute("aria-selected", "true");

    await page.getByRole("region", { name: "Composer pill" }).getByRole("tab", { name: "Hide" }).click();
    await expect(toggle).toHaveCount(0);
    expect(JSON.parse(await readFile(fixture.preferencesPath, "utf8"))).toEqual({ showInputToggle: false });
  } finally {
    await fixture.close();
  }
});


test("restricted session defaults are editable, saved, and kept across a reload", async ({ page }) => {
  const fixture = await startManagerFixture();
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Restricted sessions" });
    const subagent = card.getByRole("button", { name: "Subagent sessions" });
    const automation = card.getByRole("button", { name: "Automation tasks" });
    // Each control keeps a visible label and its own explanation; the choice
    // alone does not say which session kind it governs.
    await expect(card.getByText("Subagent sessions", { exact: true })).toBeVisible();
    await expect(card.getByText("Automation tasks", { exact: true })).toBeVisible();
    await expect(card.getByText(/default to read\/write/)).toHaveCount(2);
    // Both default to read/write; loading the page writes nothing.
    await expect(subagent).toHaveAttribute("data-value", "full");
    await expect(automation).toHaveAttribute("data-value", "full");

    await subagent.click();
    await expect(page.getByRole("menuitem", { name: "Read-only", exact: true })).toHaveCount(0);
    await page.getByRole("menuitem", { name: "Off", exact: true }).click();
    await expect(card.getByRole("status")).toHaveText("Restricted session setting saved.");
    await expect(subagent).toHaveAttribute("data-value", "off");
    expect(JSON.parse(await readFile(fixture.preferencesPath, "utf8"))).toEqual({ subagentMode: "off" });

    await page.reload();
    const reloaded = page.getByRole("region", { name: "Restricted sessions" });
    await expect(reloaded.getByRole("button", { name: "Subagent sessions" })).toHaveAttribute("data-value", "off");
    await expect(reloaded.getByRole("button", { name: "Automation tasks" })).toHaveAttribute("data-value", "full");
  } finally {
    await fixture.close();
  }
});

test("restricted session defaults offer read-only only with the official policy service", async ({ page }) => {
  const fixture = await startManagerFixture({
    sessionGateStatus: () => ({ available: true, kind: "policy" }),
  });
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Restricted sessions" });
    const subagent = card.getByRole("button", { name: "Subagent sessions" });
    await expect(subagent).toHaveAttribute("data-value", "full");
    await subagent.click();
    await expect(page.getByRole("menuitem", { name: "Read-only", exact: true })).toBeVisible();
    await page.getByRole("menuitem", { name: "Read-only", exact: true }).click();
    await expect(card.getByRole("status")).toHaveText("Restricted session setting saved.");
    await expect(subagent).toHaveAttribute("data-value", "read-only");
    expect(JSON.parse(await readFile(fixture.preferencesPath, "utf8"))).toEqual({ subagentMode: "read-only" });

    await page.reload();
    const reloaded = page.getByRole("region", { name: "Restricted sessions" });
    await expect(reloaded.getByRole("button", { name: "Subagent sessions" })).toHaveAttribute("data-value", "read-only");
    await expect(reloaded.getByRole("button", { name: "Automation tasks" })).toHaveAttribute("data-value", "full");
  } finally {
    await fixture.close();
  }
});

test("saving one restricted field preserves another hidden read-only default", async ({ page }) => {
  const fixture = await startManagerFixture();
  await writeFile(fixture.preferencesPath, JSON.stringify({ subagentMode: "read-only", automationMode: "full" }), "utf8");
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Restricted sessions" });
    const subagent = card.getByRole("button", { name: "Subagent sessions" });
    const automation = card.getByRole("button", { name: "Automation tasks" });
    await expect(subagent).toHaveAttribute("data-value", "off");
    await expect(automation).toHaveAttribute("data-value", "full");
    await automation.click();
    await page.getByRole("menuitem", { name: "Off", exact: true }).click();
    await expect(card.getByRole("status")).toHaveText("Restricted session setting saved.");
    expect(JSON.parse(await readFile(fixture.preferencesPath, "utf8"))).toEqual({
      subagentMode: "read-only", automationMode: "off",
    });
    await page.reload();
    const reloaded = page.getByRole("region", { name: "Restricted sessions" });
    await expect(reloaded.getByRole("button", { name: "Subagent sessions" })).toHaveAttribute("data-value", "off");
    await expect(reloaded.getByRole("button", { name: "Automation tasks" })).toHaveAttribute("data-value", "off");
  } finally {
    await fixture.close();
  }
});

test("explicitly choosing the displayed off replaces a saved read-only default after capability loss", async ({ page }) => {
  const fixture = await startManagerFixture();
  await writeFile(fixture.preferencesPath, JSON.stringify({ subagentMode: "read-only", automationMode: "full" }), "utf8");
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Restricted sessions" });
    const subagent = card.getByRole("button", { name: "Subagent sessions" });
    await expect(subagent).toHaveAttribute("data-value", "off");
    // The display is fail-closed off, but choosing it is still a change to the
    // saved read-only choice and must not be treated as a same-value no-op.
    await subagent.click();
    await expect(page.getByRole("menuitem", { name: "Read-only", exact: true })).toHaveCount(0);
    await page.getByRole("menuitem", { name: "Off", exact: true }).click();
    await expect(card.getByRole("status")).toHaveText("Restricted session setting saved.");
    await expect(subagent).toHaveAttribute("data-value", "off");
    expect(JSON.parse(await readFile(fixture.preferencesPath, "utf8"))).toEqual({ subagentMode: "off", automationMode: "full" });

    await page.reload();
    const reloaded = page.getByRole("region", { name: "Restricted sessions" });
    await expect(reloaded.getByRole("button", { name: "Subagent sessions" })).toHaveAttribute("data-value", "off");
  } finally {
    await fixture.close();
  }
});

test("capability loss refreshes the restricted menu on focus and after a plugin reload", async ({ page }) => {
  let capable = true;
  let restarts = 0;
  const pinned = {
    peerSource: ["{git_remote}", "{git_root}", "{cwd}"],
  };
  const fixture = await startManagerFixture({
    initialPlugin: pinned,
    restartMemoryPlugin: async () => { restarts += 1; return { restarted: true, count: 1 }; },
    sessionGateStatus: () => capable ? { available: true, kind: "policy" } : { available: true, kind: "flow" },
  });
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Restricted sessions" });
    const subagent = card.getByRole("button", { name: "Subagent sessions" });
    await expect(subagent).toHaveAttribute("data-value", "full");
    await subagent.click();
    await expect(page.getByRole("menuitem", { name: "Read-only", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    capable = false;
    const refresh = page.waitForResponse((response) => response.url().includes("/ui-preferences") && response.request().method() === "GET");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await refresh;
    await expect(subagent).toHaveAttribute("data-value", "full");
    await subagent.click();
    await expect(page.getByRole("menuitem", { name: "Read-only", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    // The provider is back and saving a config card reloads the official
    // plugin. This page was never remounted; the completed reload must refresh
    // the restriction menu without another manual page reload.
    capable = true;
    const tuning = page.getByRole("region", { name: "Recall tuning" });
    await tuning.locator("details summary").click();
    await tuning.getByLabel("Recall score threshold").fill("0.55");
    await tuning.getByRole("button", { name: "Save recall tuning" }).click();
    await expect.poll(() => restarts).toBe(1);
    await expect(subagent).toHaveAttribute("data-value", "full");
    await subagent.click();
    await expect(page.getByRole("menuitem", { name: "Read-only", exact: true })).toBeVisible();
  } finally {
    await fixture.close();
  }
});

test("a slower older preferences read cannot restore a revoked read-only option", async ({ page }) => {
  const fixture = await startManagerFixture();
  const prefs = (modes, subagentMode, effective) => ({
    ok: true,
    value: {
      showInputToggle: false, mcpTools: "no-remember", subagentMode, automationMode: "full",
      modes, effective: { subagentMode: effective, automationMode: "full" },
    },
  });
  let releaseStale;
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Restricted sessions" });
    const subagent = card.getByRole("button", { name: "Subagent sessions" });
    await expect(subagent).toHaveAttribute("data-value", "full");

    const staleReleased = new Promise((resolve) => { releaseStale = resolve; });
    let release;
    const staleHeld = new Promise((resolve) => { release = resolve; });
    let oldRequest;
    const oldArrived = new Promise((resolve) => { oldRequest = resolve; });
    let reads = 0;
    await page.route("**/ui-preferences", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      reads += 1;
      if (reads === 1) {
        // This response still claims read-only capability. A newer focus read
        // below is allowed to finish first; this old response must not publish.
        oldRequest();
        await staleReleased;
        await route.fulfill({ json: prefs(["full", "read-only", "off"], "read-only", "read-only") });
        return;
      }
      release();
      await route.fulfill({ json: prefs(["full", "off"], "read-only", "off") });
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await oldArrived;
    // While the old read is held, a newer read is issued and proves the
    // capability is gone. Releasing the old read afterwards must not revert it.
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(subagent).toHaveAttribute("data-value", "off");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForTimeout(50);
    releaseStale();
    await staleReleased;
    await page.waitForTimeout(100);
    await expect(subagent).toHaveAttribute("data-value", "off");
    await subagent.click();
    await expect(page.getByRole("menuitem", { name: "Read-only", exact: true })).toHaveCount(0);
  } finally {
    releaseStale?.();
    await fixture.close();
  }
});

test("a failed capability refresh keeps read-only out of the restricted menu", async ({ page }) => {
  let fail = false;
  const fixture = await startManagerFixture({
    sessionGateStatus: () => ({ available: true, kind: "policy" }),
  });
  await writeFile(fixture.preferencesPath, JSON.stringify({ subagentMode: "read-only", automationMode: "full" }), "utf8");
  await page.route("**/ui-preferences", (route) => {
    if (fail && route.request().method() === "GET") return route.abort("failed");
    return route.continue();
  });
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Restricted sessions" });
    const subagent = card.getByRole("button", { name: "Subagent sessions" });
    await expect(subagent).toHaveAttribute("data-value", "read-only");
    await subagent.click();
    await expect(page.getByRole("menuitem", { name: "Read-only", exact: true })).toBeVisible();
    // Re-picking the current value closes the menu without writing.
    await page.getByRole("menuitem", { name: "Read-only", exact: true }).click();
    fail = true;
    const failedRead = page.waitForEvent("requestfailed", { predicate: (request) => request.method() === "GET" && request.url().includes("/ui-preferences") });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await failedRead;
    // A failed capability read must not keep read-only available: show the
    // fail-closed effective off while retaining the hidden saved choice.
    await expect(subagent).toHaveAttribute("data-value", "off");
    await subagent.click();
    await expect(page.getByRole("menuitem", { name: "Off", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Read-only", exact: true })).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});

test("saving an unrelated preference adopts the fresh two-mode capability", async ({ page }) => {
  let capable = true;
  const fixture = await startManagerFixture({
    sessionGateStatus: () => capable ? { available: true, kind: "policy" } : { available: true, kind: "flow" },
  });
  await writeFile(fixture.preferencesPath, JSON.stringify({ subagentMode: "read-only", automationMode: "full" }), "utf8");
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Restricted sessions" });
    const subagent = card.getByRole("button", { name: "Subagent sessions" });
    await expect(subagent).toHaveAttribute("data-value", "read-only");
    capable = false;
    await page.getByRole("region", { name: "MCP tools" }).getByRole("button", { name: /OpenViking MCP tools the model may call/ }).click();
    const saved = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().includes("/ui-preferences"));
    await page.getByRole("menuitem", { name: "All", exact: true }).click();
    expect((await (await saved).json()).value.modes).toEqual(["full", "off"]);
    await expect(subagent).toHaveAttribute("data-value", "off");
    await subagent.click();
    await expect(page.getByRole("menuitem", { name: "Read-only", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    expect(JSON.parse(await readFile(fixture.preferencesPath, "utf8"))).toEqual({ subagentMode: "read-only", automationMode: "full", mcpTools: "all" });
  } finally { await fixture.close(); }
});

test("a successful commit-card reload re-samples the restricted-session capability", async ({ page }) => {
  let capable = true;
  let restarts = 0;
  const fixture = await startManagerFixture({
    initialPlugin: { peerSource: ["{git_remote}", "{git_root}", "{cwd}"] },
    sessionGateStatus: () => capable ? { available: true, kind: "policy" } : { available: true, kind: "flow" },
    restartMemoryPlugin: async () => { restarts += 1; capable = false; return { restarted: true, count: 1 }; },
  });
  await writeFile(fixture.preferencesPath, JSON.stringify({ subagentMode: "read-only", automationMode: "full" }), "utf8");
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Restricted sessions" });
    const subagent = card.getByRole("button", { name: "Subagent sessions" });
    await expect(subagent).toHaveAttribute("data-value", "read-only");
    const commit = page.getByRole("region", { name: "Capture and commit" });
    await commit.locator("details summary").click();
    await commit.getByLabel("Idle commit delay (seconds)", { exact: true }).fill("600");
    const seen = page.waitForResponse((response) => response.request().method() === "GET" && response.url().includes("/ui-preferences") && response.status() === 200);
    await commit.getByRole("button", { name: "Save commit settings" }).click();
    await expect.poll(() => restarts).toBe(1);
    const refreshed = await seen;
    expect((await refreshed.json()).value.modes).toEqual(["full", "off"]);
    await expect(subagent).toHaveAttribute("data-value", "off");
    await subagent.click();
    await expect(page.getByRole("menuitem", { name: "Read-only", exact: true })).toHaveCount(0);
  } finally { await fixture.close(); }
});

test("malformed per-field effective permissions do not turn read-only back on", async ({ page }) => {
  const fixture = await startManagerFixture();
  await page.route("**/ui-preferences", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { ok: true, value: {
      showInputToggle: false, mcpTools: "no-remember", subagentMode: "off", automationMode: "full",
      modes: ["off", "full"], effective: { subagentMode: "full", automationMode: "full" },
    } } });
    return route.continue();
  });
  let requests = 0;
  page.on("request", (request) => { if (request.method() === "GET" && request.url().includes("/ui-preferences")) requests += 1; });
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Restricted sessions" });
    // An impossible nonzero projection is rejected rather than trusted; it
    // cannot enable read-only or show an effective mode outside the capability.
    await expect(card).toHaveCount(0);
    expect(requests).toBeGreaterThan(0);
  } finally { await fixture.close(); }
});

test("a capability refusal clears the stale three-mode restricted menu", async ({ page }) => {
  let capable = true;
  let refuse = false;
  const fixture = await startManagerFixture({
    beforePreferencesWrite: () => { if (refuse) capable = false; },
    sessionGateStatus: () => capable ? { available: true, kind: "policy" } : { available: true, kind: "flow" },
  });
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "Restricted sessions" });
    const automation = card.getByRole("button", { name: "Automation tasks" });
    await automation.click();
    await page.getByRole("menuitem", { name: "Read-only", exact: true }).click();
    await expect(card.getByRole("status")).toHaveText("Restricted session setting saved.");
    await expect(automation).toHaveAttribute("data-value", "read-only");

    // The capability disappears after the menu was painted. The server refuses
    // this read-only save and returns the authoritative two-mode state.
    refuse = true;
    const subagent = card.getByRole("button", { name: "Subagent sessions" });
    await subagent.click();
    await page.getByRole("menuitem", { name: "Read-only", exact: true }).click();
    await expect(card.getByRole("status")).toHaveText("Unable to save the restricted session setting.");
    await expect(subagent).toHaveAttribute("data-value", "full");
    await expect(automation).toHaveAttribute("data-value", "off");
    await subagent.click();
    await expect(page.getByRole("menuitem", { name: "Read-only", exact: true })).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});

test("limits the MCP tools from the configuration page, defaulting to no remember", async ({ page }) => {
  const fixture = await startManagerFixture();
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "MCP tools" });
    const level = card.getByRole("button", { name: "OpenViking MCP tools the model may call" });
    await expect(level).toHaveAttribute("data-value", "no-remember");
    await expect(level).toContainText("No remember");
    // The trigger is a menu button, and the current value is part of its name
    // instead of being visible text only.
    await expect(level).toHaveAccessibleName("OpenViking MCP tools the model may call: No remember");
    // A collapsed menu button opens from the keyboard.
    await level.focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "No remember", exact: true })).toHaveAttribute("aria-current", "true");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toHaveCount(0);
    // Closing the list must not silently pick a row.
    await expect(level).toHaveAttribute("data-value", "no-remember");
    await expect(level).toBeFocused();
    // The card says the automatic pipeline is HTTP, not MCP.
    await expect(card.getByText(/long-term memory does not depend on MCP/)).toBeVisible();

    // Escape closes the open menu and returns focus to its trigger.
    await level.click();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(level).toBeFocused();

    await level.click();
    await page.getByRole("menuitem", { name: "Read-only", exact: true }).click();
    await expect(card.getByRole("status")).toHaveText("MCP tools setting saved.");
    await expect(level).toHaveAttribute("data-value", "read-only");
    expect(JSON.parse(await readFile(fixture.preferencesPath, "utf8"))).toEqual({ mcpTools: "read-only" });

    // The stored level survives a reload.
    await page.reload();
    await expect(page.getByRole("region", { name: "MCP tools" }).getByRole("button", { name: "OpenViking MCP tools the model may call" })).toHaveAttribute("data-value", "read-only");
  } finally {
    await fixture.close();
  }
});

test("Tab and Shift+Tab leave an open menu without selecting a row", async ({ page }) => {
  const fixture = await startManagerFixture();
  try {
    await page.goto(fixture.url);
    const card = page.getByRole("region", { name: "MCP tools" });
    const level = card.getByRole("button", { name: "OpenViking MCP tools the model may call" });
    await expect(level).toHaveAttribute("data-value", "no-remember");
    const before = await readFile(fixture.preferencesPath, "utf8").catch(() => null);
    const focusState = () => page.evaluate(() => ({
      onTrigger: document.activeElement?.id === "ovm-mcp-tools",
      inMenu: document.activeElement?.closest('[role="menu"]') !== null,
    }));

    // Tab on the trigger leaves the menu and moves to the next control in one press.
    await level.focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("menu")).toHaveCount(0);
    expect(await focusState()).toEqual({ onTrigger: false, inMenu: false });
    await expect(level).toHaveAttribute("data-value", "no-remember");

    // Tab on a focused row closes the menu without activating it.
    await level.click();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem").first()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("menu")).toHaveCount(0);
    expect(await focusState()).toEqual({ onTrigger: false, inMenu: false });
    await expect(level).toHaveAttribute("data-value", "no-remember");

    // Shift+Tab from the trigger also leaves in one press instead of closing into the trigger.
    await level.click();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByRole("menu")).toHaveCount(0);
    expect(await focusState()).toEqual({ onTrigger: false, inMenu: false });
    await expect(level).toHaveAttribute("data-value", "no-remember");
    expect(await readFile(fixture.preferencesPath, "utf8").catch(() => null)).toBe(before);
  } finally {
    await fixture.close();
  }
});

test("a degraded configuration view says it came from the built-in key set", async ({ page }) => {
  const fixture = await startManagerFixture();
  await page.route("**/recall-peer**", route => route.fulfill({ json: { ok: true, value: {
    peerId: "", source: "default", envOverride: "", ovcliOverride: "", sharedPeerId: "",
    restartPending: false, runtimeState: "unknown", project: {}, degraded: true,
  } } }));
  try {
    await page.goto(fixture.url);
    await expect(page.getByText(/shows the built-in key set/i)).toBeVisible();
    // A normally resolved page must not keep the warning around.
    await page.unroute("**/recall-peer**");
    await page.reload();
    await expect(page.getByText(/shows the built-in key set/i)).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});

test("the manager stylesheet stays inside its own shell", async ({ page }) => {
  const fixture = await startManagerFixture();
  try {
    await page.goto(fixture.url);
    await expect(page.locator(".ovm-shell")).toBeVisible();
    // A host page may render its own form and textarea outside the manager.
    // Global element selectors used to restyle both; scope every rule to
    // .ovm-shell and leave the rest of the page alone.
    const computed = await page.evaluate(() => {
      const form = document.createElement("form");
      const area = document.createElement("textarea");
      document.body.append(form, area);
      return { form: getComputedStyle(form).display, textarea: getComputedStyle(area).minHeight };
    });
    expect(computed.form).toBe("block");
    expect(computed.textarea).not.toBe("84px");
  } finally {
    await fixture.close();
  }
});
