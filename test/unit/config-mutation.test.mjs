import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfigRevision, readConfigSnapshot, withConfigMutation } from "../../lib/config-mutation.js";

async function tempPath(t) {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-config-mutation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "ovcli.conf");
}

test("mutations for normalized aliases of the same path wait their turn", async (t) => {
  const path = await tempPath(t);
  const events = [];
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const first = withConfigMutation(path, async () => {
    events.push("first:start");
    await blocked;
    events.push("first:end");
    return 1;
  });
  const second = withConfigMutation(join(path, "..", "ovcli.conf"), async () => {
    events.push("second:start");
    return 2;
  });
  await Promise.resolve();
  try {
    assert.deepEqual(events, ["first:start"]);
  } finally {
    release();
    await Promise.all([first, second]);
  }
  assert.deepEqual(events, ["first:start", "first:end", "second:start"]);
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
});

test("a rejected operation does not poison later operations", async (t) => {
  const path = await tempPath(t);
  const failed = withConfigMutation(path, async () => { throw new Error("dummy failure"); });
  const later = withConfigMutation(path, async () => "next");
  await assert.rejects(failed, /dummy failure/);
  assert.equal(await later, "next");
  assert.equal(await withConfigMutation(path, async () => "after cleanup"), "after cleanup");
});

test("an unrelated path can complete while another path remains blocked", async (t) => {
  const path = await tempPath(t);
  let release;
  const block = new Promise((resolve) => { release = resolve; });
  const pending = withConfigMutation(path, async () => block);
  try {
    assert.equal(await withConfigMutation(`${path}.other`, async () => "independent"), "independent");
  } finally {
    release();
    await pending;
  }
});

test("revisions bind exact text and distinguish missing from an empty file", async (t) => {
  const path = await tempPath(t);
  const missing = await readConfigRevision(path);
  assert.equal(await readConfigRevision(path), missing);
  assert.deepEqual(await readConfigSnapshot(path), { text: null, revision: missing });
  await writeFile(path, "", "utf8");
  const empty = await readConfigRevision(path);
  assert.notEqual(empty, missing);
  await writeFile(path, '{"api_key":"dummy-key"}', "utf8");
  const snapshot = await readConfigSnapshot(path);
  assert.equal(snapshot.text, '{"api_key":"dummy-key"}');
  assert.equal(snapshot.revision, await readConfigRevision(path));
  assert.notEqual(snapshot.revision, empty);
  assert.equal(snapshot.revision.includes("dummy-key"), false);
  await writeFile(path, '{ "api_key":"dummy-key" }', "utf8");
  assert.notEqual(await readConfigRevision(path), snapshot.revision);
});
