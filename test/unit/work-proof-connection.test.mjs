import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetWorkProofOfficialConnectionCache,
  resolveWorkProofOfficialConnection,
} from "../../lib/work-proof-connection.js";

const officialEntry = new URL("../../node_modules/@openviking/dsh-memory-plugin/index.mjs", import.meta.url).href;

test("resolves the official effective connection with env and host-input precedence", async t => {
  resetWorkProofOfficialConnectionCache();
  const directory = await mkdtemp(join(tmpdir(), "ovm-work-proof-connection-"));
  t.after(async () => {
    resetWorkProofOfficialConnectionCache();
    await rm(directory, { recursive: true, force: true });
  });
  const cli = join(directory, "ovcli.conf");
  const ov = join(directory, "ov.conf");
  await writeFile(cli, JSON.stringify({
    url: "http://file.example:1933", api_key: "file-dummy-key", account: "file-acct", user: "file-user",
  }));
  await writeFile(ov, "{}");
  const env = {
    ...process.env,
    HOME: directory,
    OPENVIKING_CLI_CONFIG_FILE: cli,
    OPENVIKING_CONFIG_FILE: ov,
    OPENVIKING_URL: "http://env.example:1933",
    OPENVIKING_ACCOUNT: "env-acct",
    OPENVIKING_USER: "env-user",
  };
  const fromEnv = await resolveWorkProofOfficialConnection(officialEntry, {}, directory, env);
  assert.deepEqual(fromEnv, {
    url: "http://env.example:1933", apiKey: "file-dummy-key", account: "env-acct", user: "env-user",
  });
  const fromHost = await resolveWorkProofOfficialConnection(officialEntry, {
    endpoint: "http://host.example:1933", apiKey: "host-dummy-key", account: "host-acct", user: "host-user",
  }, directory, env);
  assert.deepEqual(fromHost, {
    url: "http://host.example:1933", apiKey: "host-dummy-key", account: "host-acct", user: "host-user",
  });
  const afterRestart = await resolveWorkProofOfficialConnection(officialEntry, {}, directory, {
    ...env, OPENVIKING_ACCOUNT: "env-after-restart", OPENVIKING_URL: "http://new-env.example:1933",
  });
  assert.deepEqual(afterRestart, {
    url: "http://new-env.example:1933", apiKey: "file-dummy-key", account: "env-after-restart", user: "env-user",
  }, "the cached config module never caches a previous fiber's resolved connection");
});

test("a completely unconfigured official default stays not-configured", async t => {
  resetWorkProofOfficialConnectionCache();
  const directory = await mkdtemp(join(tmpdir(), "ovm-work-proof-unconfigured-"));
  t.after(async () => {
    resetWorkProofOfficialConnectionCache();
    await rm(directory, { recursive: true, force: true });
  });
  const env = {
    HOME: directory,
    OPENVIKING_CLI_CONFIG_FILE: join(directory, "missing-ovcli.conf"),
    OPENVIKING_CONFIG_FILE: join(directory, "missing-ov.conf"),
  };
  assert.equal(await resolveWorkProofOfficialConnection(officialEntry, {}, directory, env), null);
});
