import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);

/**
 * Fixed published test artifacts, never a production version allowlist: the
 * contract admits an official build by its audited architecture, and these
 * tarballs only make that judgement reproducible offline and in CI. Each entry
 * is pinned by URL and sha512, so a republish or a registry mix-up fails the
 * fixture instead of silently moving the baseline.
 */
const ARTIFACTS = {
  "1.0.0": {
    url: "https://registry.npmjs.org/@openviking/dsh-memory-plugin/-/dsh-memory-plugin-1.0.0.tgz",
    integrity: "zfjhdmWWEokJCDRKpCKrSCsAQrLQbsGty9GUPLuwB/f66AHn5IT+diro56YsKveepL9wRFyUD4u8+knEX6dmXA==",
  },
  "1.0.1": {
    url: "https://registry.npmjs.org/@openviking/dsh-memory-plugin/-/dsh-memory-plugin-1.0.1.tgz",
    integrity: "cp/RxdabhLJzBV8m9bRpkfJuFmzvZ2J2X3pS12TWZCKtGuvb1uTYeZKKQ7GXhLtEqUJ8hjWNrpk6CoXmIq0ryA==",
  },
  "1.0.2": {
    url: "https://registry.npmjs.org/@openviking/dsh-memory-plugin/-/dsh-memory-plugin-1.0.2.tgz",
    integrity: "6Ps0nb62uqzLug3asZ8we/MoZnTy1VCXbP06dsgOTzCUIkzD/q9Rqn+cSI1tXdWrNHANfEfoaj4PKofEteh3rQ==",
  },
  "1.0.8": {
    url: "https://registry.npmjs.org/@openviking/dsh-memory-plugin/-/dsh-memory-plugin-1.0.8.tgz",
    integrity: "fpJ2rV8s7mQ9IvyS8KPdTspER/kO3pNYBGhUlhCtIyqXGPlkkb1UJ7840p8b/MaF+kRKM0IE6POiDWnLI8aKSw==",
    policyService: true,
  },
  "1.0.12": {
    url: "https://registry.npmjs.org/@openviking/dsh-memory-plugin/-/dsh-memory-plugin-1.0.12.tgz",
    integrity: "1nQUfPJvidacsithU914tKhznhTpb6HJ1v0GmYdzK5ubPwhXQPm4T3zYI91WySnURBjZjf3f3kJijyd0B4iu9A==",
    policyService: true,
  },
};

/** Whether an audited artifact ships the public `openvikingMemory` session
 * policy service. Scenario selection depends on this capability, not on
 * comparing version strings. */
export function artifactProvidesPolicyService(version) {
  const artifact = ARTIFACTS[version];
  assert.ok(artifact, `no pinned official flow artifact for ${version}`);
  return artifact.policyService === true;
}

/** `OPENVIKING_FLOW_TGZ_<version with dots as underscores>` overrides the
 * download for one artifact; the integrity check still applies. */
function localOverride(version) {
  return process.env[`OPENVIKING_FLOW_TGZ_${version.replace(/\./g, "_")}`];
}

export async function extractFlowArtifact(root, version = "1.0.2") {
  const artifact = ARTIFACTS[version];
  assert.ok(artifact, `no pinned official flow artifact for ${version}`);
  let archive;
  const override = localOverride(version);
  if (override) {
    assert.ok((await stat(override)).size < 1_000_000);
    archive = await readFile(override);
  } else {
    let response;
    try { response = await fetch(artifact.url, { signal: AbortSignal.timeout(60_000), redirect: "error" }); }
    catch { throw new Error(`flow fixture unavailable; set OPENVIKING_FLOW_TGZ_${version.replace(/\./g, "_")} to the pinned npm ${version} tarball`); }
    if (!response.ok) throw new Error(`flow fixture unavailable: HTTP ${response.status}`);
    archive = Buffer.from(await response.arrayBuffer());
  }
  assert.ok(archive.length < 1_000_000);
  assert.equal(createHash("sha512").update(archive).digest("base64"), artifact.integrity, `fixed npm flow artifact integrity (${version})`);
  const tgz = join(root, `flow-${version}.tgz`);
  const directory = join(root, `official-${version}`);
  await writeFile(tgz, archive);
  await mkdir(directory);
  await exec("tar", ["-xzf", tgz, "-C", directory, "--strip-components=1"]);
  await symlink(fileURLToPath(new URL("../../node_modules", import.meta.url)), join(directory, "node_modules"), "dir");
  return directory;
}

export function isolatedEnv(root) {
  return {
    PATH: process.env.PATH || "", HOME: root, USERPROFILE: root,
    DSH_HOME: join(root, "dsh"), OPENVIKING_HOME: join(root, "ov"),
    OPENVIKING_CLI_CONFIG_FILE: join(root, "ov", "ovcli.conf"),
    OPENVIKING_CONFIG_FILE: join(root, "ov", "ov.conf"),
    OPENVIKING_HOOK_STATE_DIR: join(root, "hooks"), OPENVIKING_PENDING_DIR: join(root, "pending"),
    OPENVIKING_STATE_DIR: join(root, "state"), OPENVIKING_DEBUG_LOG: join(root, "flow.log"),
  };
}
