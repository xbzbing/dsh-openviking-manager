import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

async function runRunner(runner, root) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL(`../fixtures/${runner}`, import.meta.url))], {
      cwd: join(root, "workspace"),
      env: {
        PATH: process.env.PATH || "", HOME: root, USERPROFILE: root, TMPDIR: root,
        DSH_HOME: join(root, "dsh"), OPENVIKING_HOME: join(root, "ov"),
        OPENVIKING_CLI_CONFIG_FILE: join(root, "ov/ovcli.conf"),
        OPENVIKING_CONFIG_FILE: join(root, "ov/ov.conf"),
        OPENVIKING_HOOK_STATE_DIR: join(root, "hooks"),
        OPENVIKING_PENDING_DIR: join(root, "pending"),
        OPENVIKING_STATE_DIR: join(root, "state"),
        OPENVIKING_INTEGRATION_ROOT: root,
      }, stdio: ["ignore", "pipe", "pipe"], timeout: 20000,
    });
    let out = "", err = "";
    child.stdout.on("data", data => { out += data; });
    child.stderr.on("data", data => { err += data; });
    child.once("error", reject);
    child.once("close", code => done({ code, out, err }));
  });
}

for (const runner of ["openviking-read-only-runner.mjs", "openviking-read-only-apply-runner.mjs"]) {
test(`real read-only flow and actual task sources: ${runner}`, { timeout: 30000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-read-only-")));
  await mkdir(join(root, "workspace"));
  try {
    const result = await runRunner(runner, root);
    assert.equal(result.code, 0, `${result.out}\n${result.err}`);
    const summary = JSON.parse(result.out);
    if (runner === "openviking-read-only-runner.mjs") {
      assert.ok(summary.requests > 0);
      assert.ok(summary.writes > 0, "parent capture must be exercised");
      assert.equal(summary.unknown, 0);
      assert.equal(summary.forbidden, 0);
    } else {
      assert.ok(summary.reads > 0);
      assert.equal(summary.writes, 0);
    }
  } finally {
    assert.equal(await realpath(root), root);
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-read-only-")));
    await rm(root, { recursive: true, force: true });
  }
});
}

test("a resumed child of an off parent is admitted before official startup", { timeout: 30000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-read-only-")));
  await mkdir(join(root, "workspace"));
  try {
    const result = await runRunner("openviking-parent-off-apply-runner.mjs", root);
    assert.equal(result.code, 0, `${result.out}\n${result.err}`);
    const summary = JSON.parse(result.out);
    assert.equal(summary.injections, 0, "the child must not receive a profile/recall injection");
    assert.equal(summary.writes, 0, "the child must not configure, capture or commit");
    assert.equal(summary.writeGuard, true, "MCP writes must be denied with a reason");
  } finally {
    assert.equal(await realpath(root), root);
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-read-only-")));
    await rm(root, { recursive: true, force: true });
  }
});
