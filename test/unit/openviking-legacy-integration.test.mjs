import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, stat, writeFile, symlink, rm } from "node:fs/promises";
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
// OPENVIKING_LEGACY_TGZ points at an already verified copy so the gate does
// not depend on registry.npmjs.org being reachable on every run.
const URL_044 = "https://registry.npmjs.org/@openviking/dsh-memory-plugin/-/dsh-memory-plugin-0.5.44.tgz";
const INTEGRITY_044 = "62EBY3udvbmkemY2ZFAi8ClnX2Wt8AWByzb+K2Bms/kBr02dAyn7CG3EXmbeHh2bOdZRqWkefkpdhW9C6KzzCQ==";
const HINT = "set OPENVIKING_LEGACY_TGZ to a cached copy of the pinned tarball";

/** Both acquisition paths share one integrity gate: size first, then the
 * published SHA-512, so a bad cache entry fails like a bad download. */
function verifyFixture(archive) {
  assert.ok(archive.length < 1_000_000, "the pinned legacy fixture must stay below 1MB");
  assert.equal(
    createHash("sha512").update(archive).digest("base64"), INTEGRITY_044,
    "the pinned legacy fixture must match the published integrity",
  );
}

async function legacyArchive() {
  const cached = process.env.OPENVIKING_LEGACY_TGZ;
  if (cached) {
    // Stat first: a wrong path must not pull an oversized file into memory
    // before the size gate can reject it.
    assert.ok((await stat(cached)).size < 1_000_000, "OPENVIKING_LEGACY_TGZ must be the pinned 0.5.44 tarball (size)");
    const archive = await readFile(cached);
    verifyFixture(archive);
    return archive;
  }
  // A missing fixture is a fixture problem, never a compatibility failure:
  // say so instead of failing on a bare response.ok assertion.
  let response;
  try {
    response = await fetch(URL_044, { signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    throw new Error(`legacy fixture unavailable from registry.npmjs.org (${error.message}); ${HINT}`);
  }
  if (!response.ok) throw new Error(`legacy fixture unavailable: HTTP ${response.status} from registry.npmjs.org; ${HINT}`);
  const archive = Buffer.from(await response.arrayBuffer());
  verifyFixture(archive);
  return archive;
}

test("real 0.5.44 startup/runtime remains gated with the new adapter", { timeout: 120_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "ovm-official-legacy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const archive = await legacyArchive();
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
