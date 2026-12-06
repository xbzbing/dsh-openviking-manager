import assert from "node:assert/strict";
import test from "node:test";
import fs, { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { performance } from "node:perf_hooks";
import { makeManagerRoutes, MANAGER_API_PREFIX } from "../../lib/manager-api.js";

const VALUES = { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false };
const COMMIT_PATH = `${MANAGER_API_PREFIX}/commit-tuning`;
const RESTART_PATH = `${MANAGER_API_PREFIX}/recall-scope/restart`;
// The watchdog must remain real even when the production deadline is mocked.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

function latch() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

// A bounded wait also keeps the test alive while the route's timeout is unref'd.
async function withinBudget(operation) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = realSetTimeout(() => reject(new Error("Route did not reach the expected checkpoint")), 2000);
  });
  try { return await Promise.race([operation, deadline]); }
  finally { realClearTimeout(timer); }
}

async function fixture(t, restartMemoryPlugin, restartTimeoutMs) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-commit-race-")));
  const configPath = join(root, "ovcli.conf");
  const ovconfPath = join(root, "ov.conf");
  const original = { plugin: { sharedUnknown: true, dsh: { recallLimit: 7 } } };
  await writeFile(configPath, JSON.stringify(original));
  await writeFile(ovconfPath, "{}");
  t.after(async () => {
    assert.equal(await realpath(root), root);
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-commit-race-")));
    await rm(root, { recursive: true, force: true });
  });
  const routes = new Map(makeManagerRoutes({
    ovcliPath: configPath, ovconfPath, env: { DSH_HOME: join(root, "dsh"), OPENVIKING_HOME: join(root, "home"), OPENVIKING_STATE_DIR: join(root, "state"),
      OPENVIKING_CLI_CONFIG_FILE: configPath, OPENVIKING_CONFIG_FILE: ovconfPath }, restartMemoryPlugin, restartTimeoutMs,
  }).map(route => [route.path, route.handler]));
  const request = async (path, method = "GET", body) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.url = `${path}?cwd=${encodeURIComponent(root)}`;
    req.headers = { host: "127.0.0.1", "content-type": "application/json" };
    const response = {};
    const res = {
      writeHead(status, headers) { response.status = status; response.headers = headers; },
      end(text) { response.body = JSON.parse(text); },
    };
    await withinBudget(routes.get(path)(req, res));
    return response;
  };
  return { configPath, ovconfPath, original, request };
}

for (const timedOut of [false, true]) {
  test(`commit save does not dispatch another reload when manual restart ${timedOut ? "times out but remains in flight" : "wins the pre-save async window"}`, async t => {
    let clock = 0;
    t.mock.method(performance, "now", () => clock);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const restartStarted = latch();
    const releaseRestart = latch();
    const projectReadEntered = latch();
    const releaseProjectRead = latch();
    let restarts = 0;
    const f = await fixture(t, async () => {
      restarts++;
      restartStarted.resolve();
      await releaseRestart.promise;
      return { restarted: true, count: 1 };
    }, timedOut ? 25 : 1000);
    const initial = await f.request(COMMIT_PATH);
    assert.equal(initial.status, 200);
    assert.equal(initial.body.value.kind, "ready");

    // Pause only the next workspace-view prerequisite read. Other filesystem
    // operations (including the actual config save) keep their real behavior.
    const originalReadFile = fs.readFile;
    let armed = true;
    t.mock.method(fs, "readFile", async (...args) => {
      const text = await originalReadFile(...args);
      if (args[0] === f.ovconfPath && armed) {
        armed = false;
        projectReadEntered.resolve();
        await releaseProjectRead.promise;
      }
      return text;
    });
    syncBuiltinESMExports();
    const saveRequest = f.request(COMMIT_PATH, "PUT", { revision: initial.body.value.revision, values: VALUES });
    let manualRequest;
    try {
      await withinBudget(projectReadEntered.promise);
      assert.equal(restarts, 0);
      manualRequest = f.request(RESTART_PATH, "POST");
      await withinBudget(restartStarted.promise);
      if (timedOut) {
        // Exercise a DISPATCHED timeout, not a sampler that happened to run
        // slowly under full-suite load. Pre-dispatch time is deliberately frozen.
        clock += 25;
        t.mock.timers.tick(25);
        const manual = await manualRequest;
        assert.equal(manual.status, 200);
        assert.equal(manual.body.value.reason, "restart-timeout");
      }
      releaseProjectRead.resolve();
      const saved = await saveRequest;
      assert.equal(saved.status, 200);
      assert.equal(saved.headers["cache-control"], "no-store");
      assert.equal(saved.body.value.save.changed, true);
      assert.deepEqual(JSON.parse(await readFile(f.configPath, "utf8")), {
        ...f.original, plugin: { ...f.original.plugin, dsh: { ...f.original.plugin.dsh, ...VALUES } },
      });
      assert.equal(restarts, 1, "only the manual restart may dispatch before it settles");
      assert.deepEqual(saved.body.value.restart, { restarted: false, count: 0, reason: "restart-in-progress" });
      assert.equal(saved.body.value.restartPending, true);

      // Skipping the commit reload must not clear the manual operation's fence.
      const again = await f.request(RESTART_PATH, "POST");
      assert.equal(again.status, 409);
      assert.equal(again.body.code, "restart-in-progress");
      const blockedSave = await f.request(COMMIT_PATH, "PUT", { revision: saved.body.value.revision, values: VALUES });
      assert.equal(blockedSave.status, 409);
      assert.equal(blockedSave.body.code, "restart-in-progress");
      assert.equal(restarts, 1);

      releaseRestart.resolve();
      await manualRequest;
      // The HTTP timeout may have settled before the underlying restart's
      // continuation. Flush that continuation before checking the released fence.
      await new Promise(resolve => setImmediate(resolve));
      // A no-op after settlement proves the fence was released without causing
      // an automatic retry or claiming the separately saved plan was applied.
      const noOp = await f.request(COMMIT_PATH, "PUT", { revision: saved.body.value.revision, values: VALUES });
      assert.equal(noOp.status, 200);
      assert.equal(noOp.body.value.save.changed, false);
      assert.equal(noOp.body.value.restartPending, true);
      assert.equal(restarts, 1, "settling the manual restart must not enqueue another reload");
    } finally {
      releaseProjectRead.resolve();
      releaseRestart.resolve();
      await Promise.allSettled([saveRequest, manualRequest]);
      t.mock.timers.reset();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}
