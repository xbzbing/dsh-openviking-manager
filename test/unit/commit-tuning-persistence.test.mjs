import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommitTuningPatch, RevisionConflictError, saveCommitTuning } from "../../lib/commit-tuning-persistence.js";
import { readConfigRevision, withConfigMutation } from "../../lib/config-mutation.js";

const RECOMMENDED = { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false };

async function tempConfig(t, value) {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-commit-save-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "ovcli.conf");
  if (value !== undefined) await writeFile(path, JSON.stringify(value), "utf8");
  return path;
}

test("patch parser accepts exactly three strict scalars or null, never partial/coerced values", () => {
  assert.deepEqual(parseCommitTuningPatch(RECOMMENDED), RECOMMENDED);
  assert.deepEqual(parseCommitTuningPatch({ commitTokenThreshold: null, commitIdleSeconds: null, autoCommitOnCompact: null }),
    { commitTokenThreshold: null, commitIdleSeconds: null, autoCommitOnCompact: null });
  for (const body of [null, [], "dummy-secret", {}, { ...RECOMMENDED, other: true },
    { commitTokenThreshold: 250000, commitIdleSeconds: 0 },
    { ...RECOMMENDED, commitTokenThreshold: "250000" },
    { ...RECOMMENDED, commitTokenThreshold: 1000.1 },
    { ...RECOMMENDED, commitTokenThreshold: 999 },
    { ...RECOMMENDED, commitTokenThreshold: 1000001 },
    { ...RECOMMENDED, commitTokenThreshold: NaN },
    { ...RECOMMENDED, commitIdleSeconds: -1 },
    { ...RECOMMENDED, commitIdleSeconds: 604801 },
    { ...RECOMMENDED, commitIdleSeconds: Infinity },
    { ...RECOMMENDED, autoCommitOnCompact: "false" },
    { ...RECOMMENDED, autoCommitOnCompact: 0 },
    { ...RECOMMENDED, autoCommitOnCompact: undefined },
  ]) assert.throws(() => parseCommitTuningPatch(body));
  for (const commitTokenThreshold of [1000, 1000000]) {
    for (const commitIdleSeconds of [0, 1, 299, 300, 604800]) {
      assert.deepEqual(parseCommitTuningPatch({ commitTokenThreshold, commitIdleSeconds, autoCommitOnCompact: true }),
        { commitTokenThreshold, commitIdleSeconds, autoCommitOnCompact: true });
    }
  }
});

test("an uncooperative modification after the snapshot is rejected by the write-time recheck", async (t) => {
  const path = await tempConfig(t, { api_key: "dummy-key" });
  const revision = await readConfigRevision(path);
  const originalReadFile = fs.readFile;
  const externalText = '{"api_key":"dummy-key","external":"preserve"}';
  let changedExternally = false;
  t.mock.method(fs, "readFile", async (...args) => {
    const text = await originalReadFile(...args);
    if (args[0] === path && !changedExternally) {
      changedExternally = true;
      await writeFile(path, externalText, "utf8");
    }
    return text;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(saveCommitTuning(path, RECOMMENDED, revision), RevisionConflictError);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(changedExternally, true);
  assert.equal(await readFile(path, "utf8"), externalText);
});

test("one changed batch uses one atomic rename, and unchanged batches use none", async (t) => {
  const path = await tempConfig(t, { plugin: { dsh: { recallLimit: 10 } } });
  const revision = await readConfigRevision(path);
  const originalRename = fs.rename;
  let renames = 0;
  t.mock.method(fs, "rename", async (...args) => {
    if (args[1] === path) renames += 1;
    return originalRename(...args);
  });
  syncBuiltinESMExports();
  try {
    const saved = await withConfigMutation(path, () => saveCommitTuning(path, RECOMMENDED, revision));
    assert.equal(renames, 1);
    assert.equal(saved.changed, true);
    assert.deepEqual(await withConfigMutation(path, () => saveCommitTuning(path, RECOMMENDED, saved.revision)),
      { changed: false, revision: saved.revision });
    assert.equal(renames, 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("cooperating card mutations retain each other's keys inside the shared queue", async (t) => {
  const path = await tempConfig(t, { api_key: "dummy-key" });
  const first = withConfigMutation(path, async () => saveCommitTuning(path, RECOMMENDED, await readConfigRevision(path)));
  const second = withConfigMutation(path, async () => {
    const config = JSON.parse(await readFile(path, "utf8"));
    config.plugin.dsh.recallLimit = 12;
    await writeFile(path, JSON.stringify(config), "utf8");
  });
  await Promise.all([first, second]);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    api_key: "dummy-key", plugin: { dsh: { ...RECOMMENDED, recallLimit: 12 } },
  });
});

test("invalid patches and broken JSON fail atomically without disclosing JSON snippets", async (t) => {
  const path = await tempConfig(t, { api_key: "dummy-key" });
  const before = await readFile(path, "utf8");
  const revision = await readConfigRevision(path);
  await assert.rejects(saveCommitTuning(path, { ...RECOMMENDED, autoCommitOnCompact: "dummy-secret" }, revision));
  assert.equal(await readFile(path, "utf8"), before);
  await writeFile(path, '{"api_key":"dummy-secret" BROKEN', "utf8");
  const broken = await readFile(path, "utf8");
  await assert.rejects(saveCommitTuning(path, RECOMMENDED, await readConfigRevision(path)), (error) => {
    assert.equal(error.message, "ovcli.conf is not valid JSON");
    assert.equal(error.message.includes("dummy-secret"), false);
    return true;
  });
  assert.equal(await readFile(path, "utf8"), broken);
});

test("stale or malformed revisions reject before changes, including a no-op patch", async (t) => {
  const path = await tempConfig(t, { api_key: "dummy-key", plugin: { dsh: RECOMMENDED } });
  const stale = await readConfigRevision(path);
  await writeFile(path, '{"api_key":"dummy-key","plugin":{"dsh":' + JSON.stringify(RECOMMENDED) + '},"external":true}', "utf8");
  const before = await readFile(path, "utf8");
  await assert.rejects(saveCommitTuning(path, RECOMMENDED, stale), RevisionConflictError);
  assert.equal(await readFile(path, "utf8"), before);
  for (const revision of [null, undefined, 123, "", "dummy-secret-invalid", "a".repeat(63)]) {
    await assert.rejects(saveCommitTuning(path, RECOMMENDED, revision), (error) => {
      assert.equal(error.message.includes("dummy-secret"), false);
      return true;
    });
    assert.equal(await readFile(path, "utf8"), before);
  }
});

test("no-op leaves exact bytes, timestamp and missing file untouched", async (t) => {
  const path = await tempConfig(t, { plugin: { dsh: RECOMMENDED } });
  const before = await readFile(path, "utf8");
  const info = await stat(path, { bigint: true });
  const revision = await readConfigRevision(path);
  assert.deepEqual(await saveCommitTuning(path, RECOMMENDED, revision), { changed: false, revision });
  assert.equal(await readFile(path, "utf8"), before);
  const after = await stat(path, { bigint: true });
  assert.equal(after.ino, info.ino);
  assert.equal(after.mtimeNs, info.mtimeNs);
  const missing = await tempConfig(t);
  const missingRevision = await readConfigRevision(missing);
  assert.deepEqual(await saveCommitTuning(missing,
    { commitTokenThreshold: null, commitIdleSeconds: null, autoCommitOnCompact: null }, missingRevision),
    { changed: false, revision: missingRevision });
  await assert.rejects(readFile(missing), { code: "ENOENT" });
});

test("saving three knobs only merges plugin.dsh and preserves credentials and other cards", async (t) => {
  const existing = { url: "http://127.0.0.1:1933", api_key: "dummy-user-key", unknown: { preserve: true },
    plugin: { commitTokenThreshold: 140000, sharedUnknown: 1, pi: { enabled: true },
      dsh: { recallPeerScope: "actor", timeoutMs: 15000, unknown: [1, 2] } } };
  const path = await tempConfig(t, existing);
  const revision = await readConfigRevision(path);
  const result = await withConfigMutation(path, () => saveCommitTuning(path, RECOMMENDED, revision));
  assert.equal(result.changed, true);
  assert.notEqual(result.revision, revision);
  assert.equal(result.revision, await readConfigRevision(path));
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    ...existing, plugin: { ...existing.plugin, dsh: { ...existing.plugin.dsh, ...RECOMMENDED } },
  });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(result).includes("dummy-user-key"), false);
});

test("restore inheritance only deletes the three dsh keys, leaving all other layers intact", async (t) => {
  const existing = { api_key: "dummy-key", plugin: { ...RECOMMENDED, dsh: { ...RECOMMENDED, recallLimit: 10 } } };
  const path = await tempConfig(t, existing);
  await saveCommitTuning(path, { commitTokenThreshold: null, commitIdleSeconds: null, autoCommitOnCompact: null },
    await readConfigRevision(path));
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    ...existing, plugin: { ...RECOMMENDED, dsh: { recallLimit: 10 } },
  });
});

test("invalid non-object root/plugin/dsh is rejected without rewriting bytes", async (t) => {
  for (const existing of [[], null, { plugin: [] }, { plugin: null }, { plugin: "dummy-secret" },
    { plugin: { dsh: [] } }, { plugin: { dsh: null } }, { plugin: { dsh: "dummy-secret" } }]) {
    const path = await tempConfig(t, existing);
    const before = await readFile(path, "utf8");
    await assert.rejects(saveCommitTuning(path, RECOMMENDED, await readConfigRevision(path)), (error) => {
      assert.equal(error.message.includes("dummy-secret"), false);
      return true;
    });
    assert.equal(await readFile(path, "utf8"), before);
  }
});
