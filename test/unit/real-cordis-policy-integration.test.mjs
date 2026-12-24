import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../fixtures/real-cordis-policy-runner.mjs", import.meta.url));
const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));

for (const [scenario, title] of [
  ["restart-no-commit", "real Fiber.restart does not create a new commit after parent full/fork full then parent off"],
  ["read-replaced", "a replaced host.read makes live off and step full unavailable and rejects PUT without persistence"],
  ["parent-broadcast", "parent off broadcasts native policy and installs fork restrictions and skill guard"],
  ["policy-lifecycle", "manager retirement unregisters its policy resolver and remount rebinds without reviving an old service"],
  ["read-only", "official policy read-only keeps reads, blocks writes, and respects the active-step snapshot"],
  ["read-only-policy-conflict", "a wider shared policy override cannot reopen manager read-only writes or tools"],
  ["read-only-to-full", "switching read-only to full keeps the active step read-only and reopens writes after turn end"],
]) {
  test(title, { timeout: 60_000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-real-cordis-policy-")));
    const cwd = join(root, "workspace");
    await mkdir(cwd);
    try {
      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [runner, scenario], {
          cwd,
          env: {
            PATH: process.env.PATH || "",
            HOME: root,
            USERPROFILE: root,
            TMPDIR: root,
            REPO_ROOT: repo,
            DSH_HOME: join(root, "dsh"),
            OPENVIKING_HOME: join(root, "ov"),
            OPENVIKING_CLI_CONFIG_FILE: join(root, "ov", "ovcli.conf"),
            OPENVIKING_CONFIG_FILE: join(root, "ov", "ov.conf"),
            OPENVIKING_INTEGRATION_ROOT: root,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
        child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
      });
      assert.equal(result.code, 0, `${scenario}: signal=${result.signal}\n${result.stdout}\n${result.stderr}`);
      const summary = JSON.parse(result.stdout.trim());
      assert.equal(summary.scenario, scenario);
      assert.ok(summary.requests > 0, "the real manager, official plugin and mock transport must have run");
      if (scenario === "restart-no-commit") {
        assert.ok(summary.writes > 0, "the capture must reach the HTTP transport before restarting");
      }
      if (scenario === "read-replaced") {
        assert.equal(summary.status.available, false);
        assert.equal(summary.status.reason, "adapter-replaced");
      }
      if (scenario === "parent-broadcast") assert.equal(summary.status.kind, "policy");
      if (scenario === "read-only") assert.equal(summary.status.kind, "policy");
      if (scenario === "read-only-to-full") assert.equal(summary.status.kind, "policy");
      if (scenario === "read-only-policy-conflict") {
        assert.equal(summary.status.kind, "policy");
        assert.equal(summary.sharedOverride, "normal");
      }
      if (scenario === "policy-lifecycle") {
        assert.equal(summary.status.available, false);
        assert.equal(summary.status.reason, "plugin-unavailable");
      }
    } finally {
      assert.equal(await realpath(root), root);
      assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-real-cordis-policy-")));
      await rm(root, { recursive: true, force: true });
    }
  });
}
