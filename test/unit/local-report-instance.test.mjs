import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("two DSH processes share an account but never share activity; offline refresh and restart need no server", { timeout: 30_000 }, async t => {
  const prefix = join(await realpath(tmpdir()), "ovm-instance-test-");
  const home = await mkdtemp(prefix);
  t.after(async () => { assert.ok(home.startsWith(prefix)); assert.equal(await realpath(home), home); await rm(home, { recursive: true, force: true }); });
  let requests = 0;
  const upstream = createServer((_req, res) => { requests++; res.writeHead(503).end(); });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const closeUpstream = () => upstream.listening && new Promise(resolve => { upstream.closeAllConnections(); upstream.close(resolve); });
  t.after(closeUpstream);
  const config = join(home, "ovcli.conf");
  await writeFile(config, JSON.stringify({ url: `http://127.0.0.1:${upstream.address().port}`, account: "shared", user: "same", api_key: "test-only" }));

  async function launch(slot) {
    const child = fork(new URL("../fixtures/local-report-instance.mjs", import.meta.url), [], {
      execArgv: [], env: { ...process.env, HOME: home, DSH_HOME: home, OVM_STATS_SLOT: slot, OPENVIKING_CLI_CONFIG_FILE: config },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const exited = once(child, "exit");
    t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill(); await exited; });
    const [{ url }] = await Promise.race([once(child, "message"), exited.then(() => { throw new Error("Instance exited before listening"); })]);
    return {
      read: async (range = "today") => {
        const response = await fetch(`${url}?range=${range}`); assert.equal(response.status, 200);
        const body = await response.json(); assert.equal(body.ok, true); return body.value;
      },
      capture: async () => { const ready = once(child, "message"); child.send("capture"); await ready; },
      close: async () => { child.send("close"); assert.equal((await exited)[0], 0); },
    };
  }
  const first = await launch("instance-a"), second = await launch("instance-b");
  await second.capture();
  assert.equal((await second.read()).totals.sent.value, 3);
  assert.deepEqual((await first.read()).sessions, []);
  assert.equal(requests, 0);
  await closeUpstream();
  assert.equal((await first.read("7d")).totals.sent.value, 0);
  assert.equal((await second.read()).sessions[0].sessionId, "only-on-b");
  await second.close();
  const restarted = await launch("instance-b");
  assert.equal((await restarted.read()).totals.queued.value, 1);
  assert.equal((await first.read()).totals.sessions.value, 0);
  await Promise.all([first.close(), restarted.close()]);
});
