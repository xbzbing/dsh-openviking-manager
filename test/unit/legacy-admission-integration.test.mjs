import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const URL_044 = "https://registry.npmjs.org/@openviking/dsh-memory-plugin/-/dsh-memory-plugin-0.5.44.tgz";
const INTEGRITY_044 = "62EBY3udvbmkemY2ZFAi8ClnX2Wt8AWByzb+K2Bms/kBr02dAyn7CG3EXmbeHh2bOdZRqWkefkpdhW9C6KzzCQ==";

async function legacyArchive() {
  let bytes;
  if (process.env.OPENVIKING_LEGACY_TGZ) {
    assert.ok((await stat(process.env.OPENVIKING_LEGACY_TGZ)).size < 1_000_000);
    bytes = await readFile(process.env.OPENVIKING_LEGACY_TGZ);
  } else {
    let response;
    try { response = await fetch(URL_044, { signal: AbortSignal.timeout(60_000), redirect: "error" }); }
    catch { throw new Error("legacy fixture unavailable; set OPENVIKING_LEGACY_TGZ to the pinned npm 0.5.44 tarball"); }
    assert.ok(response.ok, `legacy fixture unavailable: HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  assert.ok(bytes.length < 1_000_000);
  assert.equal(createHash("sha512").update(bytes).digest("base64"), INTEGRITY_044, "published legacy fixture integrity");
  return bytes;
}

test("real manager.apply and legacy.apply share persistent and step admission", { timeout: 120_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-legacy-admission-")));
  try {
    const legacy = join(root, "legacy");
    const manager = join(root, "manager");
    const archive = join(root, "legacy.tgz");
    await writeFile(archive, await legacyArchive());
    await mkdir(legacy);
    await exec("tar", ["-xzf", archive, "-C", legacy, "--strip-components=1"]);
    await symlink(join(ROOT, "node_modules"), join(legacy, "node_modules"), "dir");
    // Copy built production modules, not a predicate rewritten for the test.
    // Their normal import.meta.resolve must select the actual old official
    // module; the shared checkout's installed 1.0.0 package stays untouched.
    await cp(join(ROOT, "lib"), join(manager, "lib"), { recursive: true });
    await writeFile(join(manager, "package.json"), JSON.stringify({ type: "module" }));
    await mkdir(join(manager, "node_modules", "@openviking"), { recursive: true });
    await symlink(legacy, join(manager, "node_modules", "@openviking", "dsh-memory-plugin"), "dir");
    await symlink(join(ROOT, "node_modules", "acorn"), join(manager, "node_modules", "acorn"), "dir");
    for (const scenario of ["persisted-off", "read-only", "parent-off", "late-child-with-parent-off", "bad-preferences", "full", "step-stability", "legacy-config"]) {
      await t.test(scenario, async () => {
        const home = join(root, scenario);
        await mkdir(home);
        const { stdout } = await exec(process.execPath, [join(ROOT, "test/fixtures/legacy-admission-runner.mjs")], {
          cwd: home, timeout: 20_000,
          env: {
            PATH: process.env.PATH || "", HOME: home, USERPROFILE: home, TMPDIR: home,
            DSH_HOME: join(home, "dsh"), OPENVIKING_HOME: join(home, "ov"),
            OPENVIKING_CLI_CONFIG_FILE: join(home, "ov", "ovcli.conf"),
            OPENVIKING_CONFIG_FILE: join(home, "ov", "ov.conf"),
            OPENVIKING_STATE_DIR: join(home, "state"), OPENVIKING_PENDING_DIR: join(home, "pending"),
            OPENVIKING_HOOK_STATE_DIR: join(home, "hooks"), OPENVIKING_DEBUG_LOG: join(home, "debug.log"),
            TEST_HOME: home, LEGACY_FIXTURE: legacy, MANAGER_FIXTURE: manager, TEST_SCENARIO: scenario,
          },
        });
        const result = JSON.parse(stdout);
        assert.equal(result.scenario, scenario);
        assert.equal(result.forbiddenRequests, 0);
        if (["full", "step-stability"].includes(scenario)) assert.ok(result.requests > 0);
        else assert.equal(result.requests, 0, "unavailable legacy reads must not initialize/capture/commit");
      });
    }
  } finally {
    assert.equal(await realpath(root), root);
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-legacy-admission-")));
    await rm(root, { recursive: true, force: true });
  }
});
