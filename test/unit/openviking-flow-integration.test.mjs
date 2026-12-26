import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { artifactProvidesPolicyService, extractFlowArtifact } from "../fixtures/openviking-artifact.mjs";

const runner = fileURLToPath(new URL("../fixtures/openviking-flow-runner.mjs", import.meta.url));

// No official or manager import in this process: both have import-time home
// defaults. Every case gets a fresh process, cwd, credentials and state roots.
const cases = [
  ["lifecycle", "official flow restores disabled start/compact/end context, deduplicates profiles and retries failures"],
  ["capture", "official flow snapshots queued captures and gates end commits independently of the active step"],
  ["deferred", "official flow recovers deferred starts and already-existing agents without a fabricated start"],
  ["live-events", "live start and dispose override a stale disabled step snapshot through the manager"],
  ["official-first", "real official + manager apply work in official-first order through dispose/reapply"],
  ["manager-first", "real official + manager apply work in manager-first order through dispose/reapply"],
];

for (const version of ["1.0.0", "1.0.1", "1.0.2", "1.0.8", "1.0.12"]) {
  const versionCases = artifactProvidesPolicyService(version)
    ? [...cases, ["inherited-off", "official policy inheritance tightens an active fork and subagent step when the parent goes off"]]
    : cases;
  for (const [scenario, title] of versionCases) {
  test(`${version}: ${title}`, { timeout: 120_000 }, async context => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-real-flow-")));
    const cwd = join(root, "workspace");
    await mkdir(cwd);
    try {
      // Every audited architecture is pinned by tarball and sha512, so the
      // integration baseline never moves with the devDependency.
      const fixture = await extractFlowArtifact(root, version);
      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [runner, scenario], {
          cwd,
          // Deliberately do not inherit OPENVIKING_*, DSH_*, proxy variables,
          // NODE_OPTIONS, HOME, or credentials from the developer's shell.
          env: {
            PATH: process.env.PATH || "",
            HOME: root,
            USERPROFILE: root,
            TMPDIR: root,
            DSH_HOME: join(root, "dsh"),
            OPENVIKING_HOME: join(root, "ov"),
            OPENVIKING_CLI_CONFIG_FILE: join(root, "ov", "ovcli.conf"),
            OPENVIKING_CONFIG_FILE: join(root, "ov", "ov.conf"),
            OPENVIKING_HOOK_STATE_DIR: join(root, "hooks"),
            OPENVIKING_PENDING_DIR: join(root, "pending"),
            OPENVIKING_STATE_DIR: join(root, "state"),
            OPENVIKING_DEBUG_LOG: join(root, "logs", "flow.log"),
            OPENVIKING_INTEGRATION_ROOT: root,
            OPENVIKING_FLOW_TEST_VERSION: version,
            OPENVIKING_FLOW_FIXTURE: fixture,
          },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 35_000,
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
      assert.equal(summary.officialVersion, version);
      assert.equal(summary.unknownRequests, 0);
      assert.equal(summary.forbiddenRequests, 0);
      assert.ok(summary.requests > 0, "a skip-only fake host is not integration evidence");
      assert.ok(summary.profileReads > 0, "the real profile path must have made HTTP reads");
      assert.ok(summary.assertions.length > 0);
      context.diagnostic(`${scenario}: HTTP=${summary.requests}, profileReads=${summary.profileReads}, unknown=0, forbidden=0; ${summary.assertions.join(" | ")}`);
    } finally {
      // Only remove the exact disposable directory created above.
      assert.equal(await realpath(root), root);
      assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-real-flow-")));
      await rm(root, { recursive: true, force: true });
    }
  });
  }
}

test("a resumed child of an off parent is admitted before official startup", { timeout: 30_000 }, async () => {
  const { spawn } = await import("node:child_process");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-real-flow-")));
  await mkdir(join(root, "workspace"));
  try {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL("../fixtures/openviking-parent-off-apply-runner.mjs", import.meta.url))], {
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
        },
        stdio: ["ignore", "pipe", "pipe"], timeout: 20_000,
      });
      let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
      child.once("error", reject);
      child.once("close", code => resolve({ code, stdout, stderr }));
    });
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.injections, 0, "the child must not receive a profile/recall injection");
    assert.equal(summary.writes, 0, "the child must not configure, capture or commit");
    assert.equal(summary.writeGuard, true, "MCP writes must be denied with a reason");
  } finally {
    assert.equal(await realpath(root), root);
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-real-flow-")));
    await rm(root, { recursive: true, force: true });
  }
});


test("the real official flow feeds local instance metrics across supported versions", { timeout: 180_000 }, async context => {
  for (const version of ["1.0.0", "1.0.1", "1.0.2", "1.0.8", "1.0.12"]) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-real-flow-")));
    await mkdir(join(root, "workspace"));
    try {
      const fixture = await extractFlowArtifact(root, version);
      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [runner, "work-proof"], {
          cwd: join(root, "workspace"),
          env: {
            PATH: process.env.PATH || "",
            HOME: root, USERPROFILE: root, TMPDIR: root,
            OVM_STATS_SLOT: "local-flow-fixture",
            DSH_HOME: join(root, "dsh"), OPENVIKING_HOME: join(root, "ov"),
            OPENVIKING_CLI_CONFIG_FILE: join(root, "ov", "ovcli.conf"),
            OPENVIKING_CONFIG_FILE: join(root, "ov", "ov.conf"),
            OPENVIKING_HOOK_STATE_DIR: join(root, "hooks"),
            OPENVIKING_PENDING_DIR: join(root, "pending"),
            OPENVIKING_STATE_DIR: join(root, "state"),
            OPENVIKING_DEBUG_LOG: join(root, "logs", "flow.log"),
            OPENVIKING_INTEGRATION_ROOT: root,
            OPENVIKING_FLOW_TEST_VERSION: version,
            OPENVIKING_FLOW_FIXTURE: fixture,
          },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 45_000,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
        child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
      });
      assert.equal(result.code, 0, `${version} work-proof: signal=${result.signal}\n${result.stdout}\n${result.stderr}`);
      const summary = JSON.parse(result.stdout.trim());
      assert.equal(summary.scenario, "work-proof");
      assert.equal(summary.officialVersion, version);
      assert.equal(summary.unknownRequests, 0);
      assert.equal(summary.forbiddenRequests, 0);
      assert.ok(summary.assertions.length >= 2, "both observer and reload assertions must run");
      context.diagnostic(`${version}: ${summary.assertions.join(" | ")}`);
    } finally {
      assert.equal(await realpath(root), root);
      assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-real-flow-")));
      await rm(root, { recursive: true, force: true });
    }
  }
});
