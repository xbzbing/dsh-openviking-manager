import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { SessionAdmissionRegistry } from "../../lib/session-admission-state.js";

const exec = promisify(execFile);
const runner = fileURLToPath(new URL("../fixtures/native-reader-recovery-runner.mjs", import.meta.url));
async function scenario(name) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-reader-recovery-")));
  try {
    const { stdout } = await exec(process.execPath, [runner, name], {
      cwd: root, timeout: 20000,
      env: { PATH: process.env.PATH || "", HOME: root, USERPROFILE: root,
        DSH_HOME: join(root, "dsh"), OPENVIKING_HOME: join(root, "ov"),
        OPENVIKING_CLI_CONFIG_FILE: join(root, "ov/ovcli.conf"), OPENVIKING_CONFIG_FILE: join(root, "ov/ov.conf"),
        OPENVIKING_HOOK_STATE_DIR: join(root, "hooks"), OPENVIKING_PENDING_DIR: join(root, "pending"),
        OPENVIKING_STATE_DIR: join(root, "state") },
    });
    return JSON.parse(stdout);
  } finally {
    assert.equal(await realpath(root), root);
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-reader-recovery-")));
    await rm(root, { recursive: true, force: true });
  }
}

test("actual compact → nonempty recall → empty step acknowledges exactly one delivered profile", async () => {
  const value = await scenario("compact");
  assert.equal(value.promptProfile, true);
  assert.equal(value.emptyProfile, false, "the already delivered profile must not be injected again");
  assert.equal(value.afterEmpty, value.afterPrompt, "do not reread to fake profile acknowledgement");
});

test("actual cwd revision reports pending then rebuilds from the current official input", async () => {
  const value = await scenario("cwd");
  assert.equal(value.before.value.available, false, "an invalidated per-agent snapshot is not a working read adapter");
  assert.equal(value.firstHasRecall, true);
  assert.equal(value.retryHasRecall, true);
  assert.equal(value.api.value.available, true);
});

test("actual repaired preferences atomically reload all choices before lifting fail-closed policy", async () => {
  const value = await scenario("preferences");
  assert.equal(value.before.value.available, false);
  assert.equal(value.saved.status, 200);
  assert.equal(value.after.value.mode, "full");
  assert.equal(value.after.value.available, true);
  assert.equal(value.other.value.mode, "off", "repair must reload the complete table, not just the saved session");
});

test("a full request cannot clear child off when the resulting read-only adapter is unavailable", async () => {
  const value = await scenario("ambiguous");
  assert.equal(value.off.status, 200);
  assert.equal(value.full.status, 409);
  assert.equal(value.full.value.mode, "off");
});

test("repairing preferences does not promote the already admitted fail-closed step", () => {
  let broken = true;
  const failed = { mode: "read-only", reason: "preferences-unavailable", canRead: true, canWrite: false };
  const policy = new SessionAdmissionRegistry(() => true, () => undefined, () => broken ? failed : undefined);
  assert.equal(policy.beginStep("main", [], 1).mode, "read-only");
  broken = false;
  assert.equal(policy.forEvent("main", "session/event").mode, "read-only");
  assert.equal(policy.live("main").mode, "full");
  assert.equal(policy.beginStep("main", [], 1).mode, "full");
});

test("preview clears only the prospective explicit choice without mutating source or step policy", () => {
  const policy = new SessionAdmissionRegistry(id => id !== "child", id => id === "parent" ? "off" : undefined);
  policy.observeSession({ id: "child", header: { origin: "subagent", parentSession: "parent" } });
  policy.setMode("child", "off");
  const admitted = policy.beginStep("child", [], 1);
  assert.equal(policy.preview("child", "full").mode, "off", "parent off still limits a full request");
  assert.equal(policy.forEvent("child", "session/event"), admitted);
  const standalone = new SessionAdmissionRegistry(() => false);
  assert.equal(standalone.preview("main", "full").mode, "full");
  assert.equal(standalone.live("main").mode, "off", "preview must not lift the live boolean policy");
});
