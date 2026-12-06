import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, realpath, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const rootUrl = new URL("../../", import.meta.url);
const runner = fileURLToPath(new URL("../fixtures/mcp-sdk-security-runner.mjs", import.meta.url));
// Candidate overrides are only for isolated development verification, never real profiles.
const dependencyRoot = process.env.MCP_SDK_TEST_ROOT || fileURLToPath(rootUrl);
assert.equal(resolve(dependencyRoot), dependencyRoot.replace(/\/$/, ""));

test("the development SDK override and generated lock retain the narrow security fix", async () => {
  const manifest = JSON.parse(await readFile(new URL("package.json", rootUrl), "utf8"));
  const lock = JSON.parse(await readFile(new URL("package-lock.json", rootUrl), "utf8"));
  assert.equal(manifest.packageManager, "npm@11.21.3");
  assert.equal(manifest.overrides["@modelcontextprotocol/client@2.0.0"], "2.3.0");
  for (const name of ["client", "core"]) {
    const entry = lock.packages[`node_modules/@modelcontextprotocol/${name}`];
    assert.equal(entry.version, "2.3.0");
    assert.equal(entry.dev, true, "the SDK remains in the official plugin's test-only host chain");
    assert.equal(entry.license, "Apache-2.0");
  }
});

for (const scenario of ["bridge", "pagination", "transport-redirect", "oauth-redirect", "oauth-issuer", "oauth-persistence"]) {
  test(`patched MCP SDK: ${scenario}`, { timeout: 15000 }, async () => {
    const base = await realpath(tmpdir());
    const root = await realpath(await mkdtemp(join(base, "ovm-sdk-security-")));
    const marker = join(root, ".fixture-owner");
    await writeFile(marker, "mcp-sdk-security-test");
    try {
      const result = await new Promise((done, reject) => {
        const child = spawn(process.execPath, [runner, scenario], {
          cwd: root,
          env: {
            PATH: process.env.PATH || "", HOME: root, USERPROFILE: root, TMPDIR: root,
            DSH_HOME: join(root, "dsh"), OPENVIKING_HOME: join(root, "ov"),
            MCP_SDK_FIXTURE_HOME: root, MCP_SDK_TEST_ROOT: dependencyRoot,
          },
          stdio: ["ignore", "pipe", "pipe"], timeout: 12000,
        });
        let out = "", err = "";
        child.stdout.on("data", data => { out += data; });
        child.stderr.on("data", data => { err += data; });
        child.once("error", reject);
        child.once("close", code => done({ code, out, err }));
      });
      assert.equal(result.code, 0, `${result.out}\n${result.err}`);
      const summary = JSON.parse(result.out);
      assert.equal(summary.case, scenario);
      assert.equal(summary.sdk, "2.3.0");
      assert.equal(summary.core, "2.3.0");
    } finally {
      assert.equal(await realpath(root), root);
      assert.ok(root.startsWith(join(base, "ovm-sdk-security-")));
      assert.equal(await readFile(marker, "utf8"), "mcp-sdk-security-test");
      await rm(root, { recursive: true, force: true });
    }
  });
}
