import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const integrity = "cp/RxdabhLJzBV8m9bRpkfJuFmzvZ2J2X3pS12TWZCKtGuvb1uTYeZKKQ7GXhLtEqUJ8hjWNrpk6CoXmIq0ryA==";
const url = "https://registry.npmjs.org/@openviking/dsh-memory-plugin/-/dsh-memory-plugin-1.0.1.tgz";

/** Fixed published test artifact, never a production version allowlist. */
export async function extractFlowArtifact(root) {
  let archive;
  if (process.env.OPENVIKING_FLOW_TGZ) {
    assert.ok((await stat(process.env.OPENVIKING_FLOW_TGZ)).size < 1_000_000);
    archive = await readFile(process.env.OPENVIKING_FLOW_TGZ);
  } else {
    let response;
    try { response = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: "error" }); }
    catch { throw new Error("flow fixture unavailable; set OPENVIKING_FLOW_TGZ to the pinned npm 1.0.1 tarball"); }
    if (!response.ok) throw new Error(`flow fixture unavailable: HTTP ${response.status}`);
    archive = Buffer.from(await response.arrayBuffer());
  }
  assert.ok(archive.length < 1_000_000);
  assert.equal(createHash("sha512").update(archive).digest("base64"), integrity, "fixed npm flow artifact integrity");
  const tgz = join(root, "flow.tgz");
  const directory = join(root, "official");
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
