import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeManagerRoutes } from "../../lib/manager-api.js";
import { isSessionOpenVikingEnabled, setOpenVikingEnabled } from "../../lib/session-toggle.js";
import { SessionModeRuntimeUnconfirmedError } from "../../lib/session-admission-state.js";

const ADMIN_PATH = "/plugins/dsh-openviking-manager/api/admin";
const SESSION_TOGGLE_PATH = "/plugins/dsh-openviking-manager/api/session-toggle";
const VERSION_PATH = "/plugins/dsh-openviking-manager/api/version";

async function withRoutes(t, ovcliPath, options = {}) {
  const root = dirname(ovcliPath);
  const ovconfPath = options.ovconfPath ?? join(root, "ov.conf");
  const env = { DSH_HOME: join(root, "dsh"), OPENVIKING_HOME: join(root, "home"), OPENVIKING_STATE_DIR: join(root, "state"),
    OPENVIKING_CLI_CONFIG_FILE: ovcliPath, OPENVIKING_CONFIG_FILE: ovconfPath, ...options.env };
  const routes = new Map(makeManagerRoutes({ ovcliPath, ovconfPath, sessionGateStatus: () => ({ available: true, kind: "flow" }), ...options, env }).map((route) => [route.path, route.handler]));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!url.searchParams.has("cwd")) url.searchParams.set("cwd", root);
    req.url = url.pathname + url.search;
    const path = url.pathname;
    const handler = routes.get(path);
    if (!handler) {
      res.writeHead(404).end();
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
  return `http://127.0.0.1:${server.address().port}`;
}

async function postAdmin(base, body) {
  const response = await fetch(`${base}${ADMIN_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await response.json();
  return { status: response.status, json };
}

test("admin without a saved endpoint tells the caller to save one first", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-manager-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = await withRoutes(t, join(directory, "ovcli.conf"));

  const { status, json } = await postAdmin(base, { operation: "accounts", rootApiKey: "root-for-test" });

  assert.equal(status, 409);
  assert.equal(json.ok, false);
  assert.equal(json.code, "endpoint-not-configured");
  assert.doesNotMatch(json.error, /url must be a non-empty string/);
});

test("admin uses the endpoint saved in ovcli.conf when no url is supplied", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-manager-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, "ovcli.conf");
  await writeFile(configPath, JSON.stringify({ url: "http://127.0.0.1:1", account: "personal", user: "alice", api_key: "keep-this-secret" }), "utf8");
  const base = await withRoutes(t, configPath);

  const { status, json } = await postAdmin(base, { operation: "accounts", rootApiKey: "root-for-test" });

  assert.equal(status, 400);
  assert.equal(json.ok, false);
  assert.equal(json.code, undefined);
});

test("admin still accepts an explicit url fallback when ovcli.conf is missing", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-manager-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = await withRoutes(t, join(directory, "ovcli.conf"));

  const { status, json } = await postAdmin(base, { operation: "accounts", rootApiKey: "root-for-test", url: "http://127.0.0.1:1" });

  assert.equal(status, 400);
  assert.equal(json.ok, false);
  assert.equal(json.code, undefined);
});

test("a saved session mode with an unreadable runtime table is reported as unconfirmed", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-manager-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessionId = `unit-session-unconfirmed-${process.pid}-${Date.now()}`;
  const base = await withRoutes(t, join(directory, "ovcli.conf"), {
    sessionAdmission: {
      get: () => ({ mode: "full", canRead: true, canWrite: true }),
      setMode: async () => { throw new SessionModeRuntimeUnconfirmedError(new Error("unreadable preferences")); },
    },
  });

  const response = await fetch(`${base}${SESSION_TOGGLE_PATH}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, mode: "off" }),
  });
  assert.equal(response.status, 409);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const json = await response.json();
  assert.equal(json.ok, false);
  assert.equal(json.code, "session-mode-unconfirmed");
  assert.match(json.error, /saved, but the runtime admission state could not be confirmed/);
  // The route must not publish the unconfirmed mode as the live one.
  assert.equal(json.value.sessionId, sessionId);
  assert.equal(json.value.enabled, true);
});

test("session-toggle reads the default and applies validated updates", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-manager-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = await withRoutes(t, join(directory, "ovcli.conf"));
  const sessionId = `unit-session-toggle-${process.pid}-${Date.now()}`;
  const qs = `?sessionId=${encodeURIComponent(sessionId)}`;

  const initial = await fetch(`${base}${SESSION_TOGGLE_PATH}${qs}`);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get("cache-control"), "no-store");
  assert.deepEqual(await initial.json(), { ok: true, value: {
    sessionId, enabled: true, available: true, modes: ["full", "off"],
  } });

  const disable = await fetch(`${base}${SESSION_TOGGLE_PATH}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, enabled: false }),
  });
  assert.equal(disable.status, 200);
  assert.deepEqual(await disable.json(), { ok: true, value: {
    sessionId, enabled: false, available: true, modes: ["full", "off"],
  } });

  const afterDisable = await fetch(`${base}${SESSION_TOGGLE_PATH}${qs}`);
  assert.equal((await afterDisable.json()).value.enabled, false);

  const missing = await fetch(`${base}${SESSION_TOGGLE_PATH}?sessionId=`);
  assert.equal(missing.status, 400);

  const badEnabled = await fetch(`${base}${SESSION_TOGGLE_PATH}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, enabled: "yes" }),
  });
  assert.equal(badEnabled.status, 400);

  const badMethod = await fetch(`${base}${SESSION_TOGGLE_PATH}${qs}`, { method: "POST" });
  assert.equal(badMethod.status, 405);

  const crossOrigin = await fetch(`${base}${SESSION_TOGGLE_PATH}${qs}`, {
    headers: { origin: "https://attacker.example" },
  });
  assert.equal(crossOrigin.status, 403);

  const oversized = await fetch(`${base}${SESSION_TOGGLE_PATH}?sessionId=${"x".repeat(513)}`);
  assert.equal(oversized.status, 400);
});

test("read-only session mode is exposed and accepted only with the official policy service", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-manager-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessionId = `unit-session-read-only-${process.pid}-${Date.now()}`;
  let selected = "full";
  let policy = true;
  const seen = [];
  const base = await withRoutes(t, join(directory, "ovcli.conf"), {
    sessionGateStatus: () => policy ? { available: true, kind: "policy" } : { available: true, kind: "flow" },
    sessionAdmission: {
      get: () => ({
        mode: selected, reason: "user", canRead: selected !== "off", canWrite: selected === "full",
      }),
      setMode: async (_id, mode) => { seen.push(mode); selected = mode; },
    },
  });
  const put = async (mode) => fetch(`${base}${SESSION_TOGGLE_PATH}`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, mode }),
  });
  try {
    const initial = await (await fetch(`${base}${SESSION_TOGGLE_PATH}?sessionId=${sessionId}`)).json();
    assert.deepEqual(initial.value.modes, ["full", "read-only", "off"]);
    assert.equal(initial.value.mode, "full");

    const saved = await put("read-only");
    assert.equal(saved.status, 200);
    const value = (await saved.json()).value;
    assert.equal(value.mode, "read-only");
    assert.equal(value.enabled, true);
    assert.equal(value.canRead, true);
    assert.equal(value.canWrite, false);
    assert.deepEqual(value.modes, ["full", "read-only", "off"]);
    assert.deepEqual(seen, ["read-only"]);

    assert.equal((await put("off")).status, 200);
    policy = false;
    const refused = await put("read-only");
    assert.equal(refused.status, 409);
    const refusedJson = await refused.json();
    assert.equal(refusedJson.code, "session-mode-unsupported");
    assert.deepEqual(refusedJson.value.modes, ["full", "off"]);
    assert.deepEqual(seen, ["read-only", "off"], "the unsupported request never reached the runtime");
  } finally {
    setOpenVikingEnabled(sessionId, true);
  }
});

test("a session mode PUT samples capability again after its async admission update", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-manager-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessionId = `session-race-${process.pid}-${Date.now()}`;
  let policy = true;
  let selected = "full";
  const base = await withRoutes(t, join(directory, "ovcli.conf"), {
    sessionGateStatus: () => policy ? { available: true, kind: "policy" } : { available: true, kind: "flow" },
    sessionAdmission: {
      get: () => {
        // Mirror the real registry: lost capability makes a stored read-only
        // choice effective off while the choice itself remains persisted.
        const mode = !policy && selected === "read-only" ? "off" : selected;
        return { mode, reason: "user", canRead: mode !== "off", canWrite: mode === "full" };
      },
      requestedMode: () => selected,
      setMode: async (_id, mode) => { selected = mode; policy = false; },
    },
  });
  try {
    const response = await fetch(`${base}${SESSION_TOGGLE_PATH}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, mode: "read-only" }),
    });
    assert.equal(response.status, 200);
    const json = await response.json();
    assert.deepEqual(json.value.modes, ["full", "off"], "the completed response must not advertise the lost capability");
    assert.equal(json.value.mode, "off", "read-only takes effect as fail-closed off without the policy service");
  } finally {
    setOpenVikingEnabled(sessionId, true);
  }
});

test("an unavailable session gate reports capability and rejects PUT without changing state", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-gate-unavailable-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessionId = `unavailable-${process.pid}`;
  let available = false;
  const base = await withRoutes(t, join(directory, "ovcli.conf"), {
    sessionGateStatus: () => available
      ? { available: true, kind: "flow" }
      : { available: false, kind: "unavailable", reason: "adapter-unavailable" },
  });
  const initial = await fetch(`${base}${SESSION_TOGGLE_PATH}?sessionId=${sessionId}`);
  assert.equal(initial.headers.get("cache-control"), "no-store");
  assert.deepEqual((await initial.json()).value, {
    sessionId, enabled: true, available: false, modes: ["full", "off"], reason: "adapter-unavailable",
  });
  const put = async (enabled) => fetch(`${base}${SESSION_TOGGLE_PATH}`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, enabled }),
  });
  const rejected = await put(false);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).code, "session-gate-unavailable");
  assert.equal(isSessionOpenVikingEnabled(sessionId), true);
  available = true;
  assert.equal((await put(false)).status, 200);
  assert.equal(isSessionOpenVikingEnabled(sessionId), false);
  available = false;
  const lost = await put(true);
  assert.equal(lost.status, 409);
  assert.deepEqual((await lost.json()).value, {
    sessionId, enabled: false, available: false, modes: ["full", "off"], reason: "adapter-unavailable",
  });
  assert.equal(isSessionOpenVikingEnabled(sessionId), false);
  // Losing the capability does not rewrite the user's policy.
});

test("version returns the local version view without a remote check by default", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-manager-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = await withRoutes(t, join(directory, "ovcli.conf"));

  const response = await fetch(`${base}${VERSION_PATH}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const json = await response.json();
  assert.equal(json.ok, true);
  assert.equal(typeof json.value.current, "string");
  assert.equal(json.value.checkedRemote, false);
  assert.equal(json.value.repositoryUrl, "https://github.com/xbzbing/dsh-openviking-manager");

  const badMethod = await fetch(`${base}${VERSION_PATH}`, { method: "POST" });
  assert.equal(badMethod.status, 405);

  const crossOrigin = await fetch(`${base}${VERSION_PATH}`, { headers: { origin: "https://attacker.example" } });
  assert.equal(crossOrigin.status, 403);
});

/** A raw request is the only way to set a Host header: `fetch` always derives
 * it from the URL, which is exactly what a DNS-rebinding page does not do. */
function rawRequest(base, path, headers) {
  const target = new URL(path, base);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      headers,
    }, (response) => {
      response.resume();
      response.on("end", () => resolve({ status: response.statusCode }));
    });
    request.on("error", reject);
    request.end();
  });
}

test("refuses a Host it does not serve, even when Origin agrees", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-manager-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = await withRoutes(t, join(directory, "ovcli.conf"));

  // This is the DNS-rebinding shape: the page's own name is the Host and the
  // Origin matches it, so a plain same-origin comparison would pass.
  const rebound = await rawRequest(base, VERSION_PATH, { host: "evil.example:3080", origin: "http://evil.example:3080" });
  assert.equal(rebound.status, 403);

  // A Host is an authority, not a URL: userinfo must not smuggle loopback in.
  const userinfo = await rawRequest(base, VERSION_PATH, { host: "evil.example@127.0.0.1:3080", origin: "http://evil.example@127.0.0.1:3080" });
  assert.equal(userinfo.status, 403);

  const normal = await rawRequest(base, VERSION_PATH, { host: new URL(base).host, origin: base });
  assert.equal(normal.status, 200);
});

test("accepts an explicitly allowed authority and refuses a cross-site fetch", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-manager-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = await withRoutes(t, join(directory, "ovcli.conf"), { allowedHosts: ["manager.example"] });

  const allowed = await rawRequest(base, VERSION_PATH, { host: "manager.example", origin: "http://manager.example" });
  assert.equal(allowed.status, 200);

  const crossSite = await fetch(`${base}${VERSION_PATH}`, { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(crossSite.status, 403);
});

test("a session mode save notifies the host after the live flag changes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-manager-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessionId = `unit-session-policy-notify-${process.pid}-${Date.now()}`;
  setOpenVikingEnabled(sessionId, true);
  const seen = [];
  const base = await withRoutes(t, join(directory, "ovcli.conf"), {
    onSessionModeChanged: id => seen.push({ id, enabled: isSessionOpenVikingEnabled(id) }),
  });
  try {
    const response = await fetch(`${base}${SESSION_TOGGLE_PATH}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, enabled: false }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(seen, [{ id: sessionId, enabled: false }]);
  } finally {
    setOpenVikingEnabled(sessionId, true);
  }
});
