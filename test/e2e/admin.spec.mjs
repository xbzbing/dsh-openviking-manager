import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { bindFixtureCwd, managerFixtureOptions } from "../fixtures/manager-env.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

// "List accounts" is now the first tab; its action lives inside that panel, and
// the add-user panel repeats it, so scope the lookup to the list-accounts panel.
const listAccountsPanel = (page) => page.locator("#ovm-panel-list-accounts");
const listAccountsAction = (page) => listAccountsPanel(page).getByRole("button", { name: "List accounts" });

async function startOpenVikingFixture() {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const key = req.headers["x-api-key"];
    const reply = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (path === "/health") return reply(200, { status: "ok" });
    if (path === "/ready") return reply(200, { status: "ready" });
    if (path === "/api/v1/system/status" && key === "keep-this-secret") return reply(200, { result: { account: "personal", user: "alice" } });
    if (path === "/api/v1/admin/accounts" && key === "root-for-test") return reply(200, { result: [{ account_id: "personal" }, { account_id: "archive" }] });
    if (path === "/api/v1/admin/accounts/personal/users" && key === "root-for-test") return reply(200, { result: [{ user_id: "alice", role: "admin" }, { user_id: "bob", role: "user" }] });
    return reply(401, { error: "unauthorized" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    // Destroy idle keep-alive sockets before awaiting close: otherwise a
    // lingering browser connection keeps the server "busy" until its idle
    // timeout and can eat the whole test budget during teardown.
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

async function startManagerFixture(openVikingUrl, { writeConfig = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ov-manager-e2e-admin-"));
  const configPath = join(directory, "ovcli.conf");
  if (writeConfig) {
    // Pre-seeded so first-load initialisation writes nothing: see probe.spec.mjs.
    await writeFile(configPath, JSON.stringify({
      url: openVikingUrl,
      api_key: "keep-this-secret",
      account: "personal",
      user: "alice",
      plugin: { dsh: { recallPeerScope: "actor", scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000 } },
    }), "utf8");
  }
  const script = await readFile(join(root, "lib", "standalone.js"));
  const api = await import(join(root, "lib", "manager-api.js"));
  const routes = new Map(api.makeManagerRoutes(managerFixtureOptions(directory, { ovcliPath: configPath })).map((route) => [route.path, route.handler]));
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") return res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>');
    if (url.pathname === "/app.js") return res.writeHead(200, { "content-type": "application/javascript" }).end(script);
    bindFixtureCwd(req, url, directory);
    const handler = routes.get(url.pathname);
    if (handler) return handler(req, res);
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    // Destroy idle keep-alive sockets before awaiting close: otherwise a
    // lingering browser connection keeps the server "busy" until its idle
    // timeout and can eat the whole test budget during teardown.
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

test("lays out the recovery toggle inline with its heading", async ({ page }) => {
  const openViking = await startOpenVikingFixture();
  const manager = await startManagerFixture(openViking.url);
  try {
    await page.goto(manager.url);
    const summary = page.locator("details.ovm-recovery > summary");
    await expect(summary).toHaveCSS("display", "flex");
    await expect(summary).toHaveCSS("align-items", "center");

    const marker = await summary.evaluate((element) => {
      const style = getComputedStyle(element, "::after");
      return { float: style.float, borderTopWidth: style.borderTopWidth, width: style.width };
    });
    expect(marker.float).toBe("none");
    expect(marker.borderTopWidth).toBe("1px");
    expect(marker.width).toBe("24px");

    // Measure both boxes in one evaluation. The manager keeps rendering cards
    // after the first paint, and two separate boundingBox() round trips can
    // straddle that reflow: the CI flake compared a heading and a summary from
    // different layouts and reported a 247px delta, not a 2px layout error.
    // Both rects here come from the same layout, so a card moving down the page
    // (which shifts both elements together) cannot fail the assertion.
    const centerDelta = await summary.evaluate((element) => {
      const heading = element.querySelector("h2");
      if (heading === null) throw new Error("the recovery heading is missing");
      const toggle = element.getBoundingClientRect();
      const title = heading.getBoundingClientRect();
      return Math.abs((title.y + title.height / 2) - (toggle.y + toggle.height / 2));
    });
    expect(centerDelta).toBeLessThan(3);
  } finally {
    await manager.close();
    await openViking.close();
  }
});

test("opens the recovery section on the list-accounts tab", async ({ page }) => {
  const openViking = await startOpenVikingFixture();
  const manager = await startManagerFixture(openViking.url);
  try {
    await page.goto(manager.url);
    await page.locator("details.ovm-recovery summary").click();

    const tabs = page.getByRole("tablist", { name: "Recover or initialize access" }).getByRole("tab");
    await expect(tabs).toHaveCount(4);
    await expect(tabs.first()).toHaveText("List accounts");
    await expect(page.getByRole("tab", { name: "List accounts" })).toHaveAttribute("aria-selected", "true");
    await expect(listAccountsPanel(page)).toBeVisible();
    await expect(page.locator("#ovm-panel-create-account")).not.toBeVisible();
  } finally {
    await manager.close();
    await openViking.close();
  }
});

test("distinguishes creating an account from adding a user", async ({ page }) => {
  const openViking = await startOpenVikingFixture();
  const manager = await startManagerFixture(openViking.url);
  try {
    await page.goto(manager.url);
    await page.locator("details.ovm-recovery summary").click();
    await page.getByRole("tab", { name: "Create account" }).click();

    const createAccount = page.locator("#ovm-panel-create-account");
    const createUser = page.locator("#ovm-panel-create-user");
    await expect(createAccount.getByText("Creates a new account together with its first admin user.")).toBeVisible();
    expect(await createAccount.getByLabel("Account ID").evaluate((element) => element.tagName)).toBe("INPUT");

    await page.getByRole("tab", { name: "Create user" }).click();
    await expect(createUser.getByText("Adds a user to an account that already exists.")).toBeVisible();
    await expect(createUser.getByText(/List accounts first/)).toBeVisible();
    await expect(page.getByRole("tab", { name: "Create user" })).toHaveAttribute("aria-selected", "true");
    expect(await createUser.getByRole("button", { name: "Create user" }).isDisabled()).toBe(true);
  } finally {
    await manager.close();
    await openViking.close();
  }
});

test("loads accounts from inside the add-user panel", async ({ page }) => {
  const openViking = await startOpenVikingFixture();
  const manager = await startManagerFixture(openViking.url);
  try {
    await page.goto(manager.url);
    await page.locator("details.ovm-recovery summary").click();
    await page.getByLabel("Temporary root API key").fill("root-for-test");
    await page.getByRole("tab", { name: "Create user" }).click();

    const createUser = page.locator("#ovm-panel-create-user");
    await expect(createUser.getByText(/List accounts first/)).toBeVisible();
    await expect(createUser.getByRole("button", { name: "Create user" })).toBeDisabled();
    await expect(createUser.getByRole("button", { name: "List accounts" })).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

    await createUser.getByRole("button", { name: "List accounts" }).click();

    await expect(createUser.getByLabel("Account ID")).toHaveValue("personal");
    await expect(createUser.getByRole("button", { name: "Create user" })).toBeEnabled();
  } finally {
    await manager.close();
    await openViking.close();
  }
});

test("lists existing accounts and users using one temporary root key", async ({ page }) => {
  const openViking = await startOpenVikingFixture();
  const manager = await startManagerFixture(openViking.url);
  try {
    await page.goto(manager.url);
    await page.locator("details.ovm-recovery summary").click();
    await expect(page.getByRole("tablist", { name: "Recover or initialize access" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "List accounts" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("heading", { name: "Create account and first user" })).not.toBeVisible();

    await page.getByLabel("Temporary root API key").fill("root-for-test");
    await listAccountsAction(page).click();
    await expect(page.getByText(/Found 2 account/)).toBeVisible();
    await page.getByLabel("Existing account").selectOption("personal");
    await expect(page.getByText(/Found 2 user\(s\) in personal/)).toBeVisible();
    await expect(page.getByLabel("Existing user")).toHaveValue("alice");
    await expect(page.locator("body")).not.toContainText("root-for-test");

    // Once accounts are listed, adding a user picks from them instead of typing one.
    await page.getByRole("tab", { name: "Create user" }).click();
    await expect(page.getByRole("tab", { name: "Create user" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("heading", { name: "Create user in current account" })).toBeVisible();
    const createUser = page.locator("#ovm-panel-create-user");
    const accountField = createUser.getByLabel("Account ID");
    expect(await accountField.evaluate((element) => element.tagName)).toBe("SELECT");
    await expect(accountField.locator("option")).toHaveCount(3);
    await expect(accountField).toHaveValue("personal");
    await expect(createUser.getByRole("button", { name: "Create user" })).toBeEnabled();
  } finally {
    await manager.close();
    await openViking.close();
  }
});

test("asks to save the endpoint before recovery tools when no config is saved", async ({ page }) => {
  const openViking = await startOpenVikingFixture();
  const manager = await startManagerFixture(openViking.url, { writeConfig: false });
  try {
    await page.goto(manager.url);
    await page.locator("details.ovm-recovery summary").click();
    // Scoped to the endpoint hint: the isolation card may show its own
    // reload-fallback alert alongside it.
    const endpointAlert = page.getByRole("alert").filter({ hasText: "Save the OpenViking endpoint above first" });
    await expect(endpointAlert).toContainText("Save the OpenViking endpoint above first");

    await page.getByLabel("Temporary root API key").fill("root-for-test");
    await listAccountsAction(page).click();

    await expect(endpointAlert).toContainText("Save the OpenViking endpoint above first");
    await expect(page.locator("body")).not.toContainText("url must be a non-empty string");
  } finally {
    await manager.close();
    await openViking.close();
  }
});

test("unlocks recovery tools once the endpoint is saved", async ({ page }) => {
  const openViking = await startOpenVikingFixture();
  const manager = await startManagerFixture(openViking.url, { writeConfig: false });
  try {
    await page.goto(manager.url);
    await page.locator("details.ovm-recovery summary").click();
    // Scoped: the isolation card's reload-fallback alert may coexist.
    const endpointAlert = page.getByRole("alert").filter({ hasText: "Save the OpenViking endpoint above first" });
    await expect(endpointAlert).toBeVisible();

    await page.getByLabel("OpenViking endpoint").fill(openViking.url);
    await page.getByRole("textbox", { name: "Account", exact: true }).fill("personal");
    await page.getByRole("textbox", { name: "User", exact: true }).fill("alice");
    await page.getByRole("button", { name: "Save configuration" }).click();
    await expect(page.getByRole("status").first()).toContainText("Configuration saved");
    await expect(endpointAlert).not.toBeVisible();

    await page.getByLabel("Temporary root API key").fill("root-for-test");
    await listAccountsAction(page).click();
    await expect(page.getByText(/Found 2 account/)).toBeVisible();
  } finally {
    await manager.close();
    await openViking.close();
  }
});
