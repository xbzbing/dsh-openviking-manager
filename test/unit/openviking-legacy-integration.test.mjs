import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
// An npm alias cannot share 0.1.7-rc.2 peers with the old npm range (npm's
// prerelease rules differ from DSH's). Fetch immutable test source, verify its
// published integrity, and run it against the installed host dependencies.
const URL_044 = "https://registry.npmjs.org/@openviking/dsh-memory-plugin/-/dsh-memory-plugin-0.5.44.tgz";
const INTEGRITY_044 = "62EBY3udvbmkemY2ZFAi8ClnX2Wt8AWByzb+K2Bms/kBr02dAyn7CG3EXmbeHh2bOdZRqWkefkpdhW9C6KzzCQ==";

test("real 0.5.44 startup/runtime remains gated with the new adapter", { timeout: 120_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "ovm-official-legacy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const response = await fetch(URL_044, { signal: AbortSignal.timeout(60_000) });
  assert.equal(response.ok, true, "the pinned legacy compatibility fixture must be available, never skipped");
  const archive = Buffer.from(await response.arrayBuffer());
  assert.ok(archive.length < 1_000_000);
  assert.equal(createHash("sha512").update(archive).digest("base64"), INTEGRITY_044);
  const tgz = join(home, "legacy.tgz");
  const legacy = join(home, "legacy");
  await writeFile(tgz, archive);
  await mkdir(legacy);
  await exec("tar", ["-xzf", tgz, "-C", legacy, "--strip-components=1"]);
  await symlink(join(ROOT, "node_modules"), join(legacy, "node_modules"), "dir");
  // Do not inherit NODE_OPTIONS, profile/proxy variables or credentials into
  // the process importing the old official modules.
  const env = {
    PATH: process.env.PATH || "", HOME: home, USERPROFILE: home,
    DSH_HOME: join(home, "dsh"), LEGACY_FIXTURE: legacy, TEST_HOME: home,
  };
  const { stdout } = await exec(process.execPath, [join(ROOT, "test/fixtures/openviking-legacy-runner.mjs")], {
    cwd: home, env, timeout: 30_000,
  });
  assert.match(stdout, /legacy startup and runtime: PASS/);
});
