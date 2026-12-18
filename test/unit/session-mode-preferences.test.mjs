import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { loadSessionModesSync, saveSessionMode } from "../../lib/session-mode-preferences.js";
import { withConfigMutation } from "../../lib/config-mutation.js";
import { loadUiPreferencesSync, saveUiPreferences } from "../../lib/ui-preferences.js";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const modeEntries = (count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`session-${i}`, "off"]));

async function temporaryPreferences(t) {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-session-modes-"));
  const owned = await realpath(directory);
  t.after(async () => {
    assert.equal(await realpath(directory), owned);
    assert.equal(dirname(owned), await realpath(tmpdir()));
    assert.ok(basename(owned).startsWith("dsh-ovm-session-modes-"));
    await rm(owned, { recursive: true, force: true });
  });
  return join(directory, "preferences.json");
}

test("loading missing preferences is pure and does not persist runtime defaults", async (t) => {
  const path = await temporaryPreferences(t);
  assert.deepEqual(loadSessionModesSync(path), {});
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("a stored read-only choice is preserved across load and write-back", async (t) => {
  const path = await temporaryPreferences(t);
  await writeFile(path, JSON.stringify({
    showInputToggle: true, futureRoot: { keep: 1 },
    sessionModes: { legacy: "read-only", closed: "off", current: "full", future: { keep: 2 }, wrong: true },
  }), "utf8");
  // Read-only is a real mode again when the official 1.0.8+ policy service is
  // available; persistence never rewrites it to full. Invalid values keep
  // their existing filtered-and-preserved handling.
  assert.deepEqual(loadSessionModesSync(path), { legacy: "read-only", closed: "off", current: "full" });
  await saveSessionMode(path, "next", "off");
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored.sessionModes, {
    legacy: "read-only", closed: "off", current: "full", future: { keep: 2 }, wrong: true, next: "off",
  });
  // Idempotent: a second load and write do not change the stored values.
  assert.deepEqual(loadSessionModesSync(path), { legacy: "read-only", closed: "off", current: "full", next: "off" });
  await saveSessionMode(path, "next", "off");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).sessionModes.legacy, "read-only");
  assert.deepEqual(stored.futureRoot, { keep: 1 });
  assert.equal(stored.showInputToggle, true);
});

test("off persists while full removes only the selected override", async (t) => {
  const path = await temporaryPreferences(t);
  await saveSessionMode(path, "first", "off");
  await saveSessionMode(path, "second", "off");
  await saveSessionMode(path, "first", "full");
  assert.deepEqual(loadSessionModesSync(path), { second: "off" });
  await saveSessionMode(path, "second", "full");
  assert.deepEqual(loadSessionModesSync(path), {});
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).sessionModes, {});
});

test("full on a missing override and unchanged choices never rewrite or create files", async (t) => {
  const path = await temporaryPreferences(t);
  await saveSessionMode(path, "main", "full");
  await assert.rejects(stat(path), { code: "ENOENT" });
  const text = '{ "sessionModes": { "main": "off" }, "unknown": [1, 2] }';
  await writeFile(path, text, "utf8");
  await utimes(path, 10, 10);
  const before = await stat(path);
  await saveSessionMode(path, "main", "off");
  await saveSessionMode(path, "other", "full");
  const after = await stat(path);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(await readFile(path, "utf8"), text);
});

test("valid IDs are opaque; unknown or invalid stored entries are ignored but preserved", async (t) => {
  const path = await temporaryPreferences(t);
  const stored = {
    showInputToggle: true, disableMcpRemember: false, futureRoot: { keep: "dummy" },
    sessionModes: { known: "full", future: { mode: "new-mode" }, wrong: true, "": "off", " padded ": "off", ["a".repeat(513)]: "off" },
  };
  await writeFile(path, JSON.stringify(stored), "utf8");
  assert.deepEqual(loadSessionModesSync(path), { known: "full" });
  await saveSessionMode(path, "opaque/非UUID:id?x#y", "off");
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved, { ...stored, sessionModes: { ...stored.sessionModes, "opaque/非UUID:id?x#y": "off" } });
  assert.deepEqual(loadUiPreferencesSync(path), { showInputToggle: true, mcpTools: "all", subagentMode: "full", automationMode: "full" });
});

test("prototype-shaped JSON keys remain own data without prototype pollution", async (t) => {
  const path = await temporaryPreferences(t);
  await writeFile(path, '{"__proto__":{"dummy":true},"constructor":{"keep":1},"sessionModes":{"__proto__":"off","constructor":"read-only","toString":"full","future":{"keep":2}}}', "utf8");
  const loaded = loadSessionModesSync(path);
  assert.equal(Object.hasOwn(loaded, "__proto__"), true);
  assert.equal(loaded.__proto__, "off");
  assert.equal(loaded.constructor, "read-only");
  assert.equal(loaded.toString, "full");
  assert.equal({}.dummy, undefined);
  await saveSessionMode(path, "__proto__", "off");
  let stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored.__proto__, { dummy: true });
  assert.equal(stored.sessionModes.__proto__, "off");
  assert.deepEqual(stored.sessionModes.future, { keep: 2 });
  await saveSessionMode(path, "__proto__", "full");
  stored = JSON.parse(await readFile(path, "utf8"));
  assert.equal(Object.hasOwn(stored.sessionModes, "__proto__"), false);
  assert.deepEqual(stored.constructor, { keep: 1 });
  assert.equal({}.dummy, undefined);
});

test("a new prototype-shaped session ID is persisted as own data", async (t) => {
  const path = await temporaryPreferences(t);
  await saveSessionMode(path, "__proto__", "off");
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.equal(Object.hasOwn(stored.sessionModes, "__proto__"), true);
  assert.equal(stored.sessionModes.__proto__, "off");
  assert.equal(loadSessionModesSync(path).__proto__, "off");
  await saveSessionMode(path, "constructor", "off");
  assert.equal(loadSessionModesSync(path).constructor, "off");
});

test("IDs and modes are validated exactly without echoing their values", async (t) => {
  const path = await temporaryPreferences(t);
  await writeFile(path, "{}", "utf8");
  for (const id of [null, undefined, 1, {}, "", "  ", " main", "main ", "a".repeat(513)]) {
    await assert.rejects(saveSessionMode(path, id, "off"), /session id/i);
  }
  for (const mode of [null, undefined, true, "FULL", "readonly", " off", { dummy: true }, "dummy-secret-mode"]) {
    await assert.rejects(saveSessionMode(path, "main", mode), (error) => /mode/i.test(error.message) && !error.message.includes("dummy-secret-mode"));
  }
  assert.equal(await readFile(path, "utf8"), "{}");
  const maximum = "x".repeat(512);
  await saveSessionMode(path, maximum, "off");
  assert.equal(loadSessionModesSync(path)[maximum], "off");
});

test("corrupt JSON or non-object structures reject reads and writes without exposing contents", async (t) => {
  const path = await temporaryPreferences(t);
  for (const text of ['{"dummy-secret":"not closed', "null", "[]", "true", '"dummy-secret"', '{"sessionModes":null}', '{"sessionModes":[]}', '{"sessionModes":"dummy-secret"}']) {
    await writeFile(path, text, "utf8");
    assert.throws(() => loadSessionModesSync(path), (error) => !error.message.includes("dummy-secret") && /preferences/i.test(error.message));
    await assert.rejects(saveSessionMode(path, "main", "off"), (error) => !error.message.includes("dummy-secret") && /preferences/i.test(error.message));
    assert.equal(await readFile(path, "utf8"), text);
  }
});

test("non-file inputs fail generically and are not replaced", async (t) => {
  const path = await temporaryPreferences(t);
  await mkdir(path);
  assert.throws(() => loadSessionModesSync(path), /preferences/i);
  await assert.rejects(saveSessionMode(path, "main", "off"), /preferences/i);
  assert.equal((await stat(path)).isDirectory(), true);
});

test("all existing mode entries count towards the limit, including unknown future fields", async (t) => {
  const path = await temporaryPreferences(t);
  const modes = modeEntries(2048);
  modes["session-0"] = { future: true };
  await writeFile(path, JSON.stringify({ sessionModes: modes, futureRoot: "dummy" }), "utf8");
  assert.equal(Object.keys(loadSessionModesSync(path)).length, 2047);
  const before = await readFile(path, "utf8");
  await assert.rejects(saveSessionMode(path, "overflow", "off"), /2048/);
  assert.equal(await readFile(path, "utf8"), before);
  await saveSessionMode(path, "session-1", "off");
  assert.equal(loadSessionModesSync(path)["session-1"], "off");
  await saveSessionMode(path, "session-2", "full");
  await saveSessionMode(path, "replacement", "off");
  assert.equal(Object.keys(JSON.parse(await readFile(path, "utf8")).sessionModes).length, 2048);
});

test("already excessive entry counts reject even no-op reads and writes", async (t) => {
  const path = await temporaryPreferences(t);
  const before = JSON.stringify({ sessionModes: modeEntries(2049) });
  await writeFile(path, before, "utf8");
  assert.throws(() => loadSessionModesSync(path), /2048/);
  await assert.rejects(saveSessionMode(path, "session-0", "off"), /2048/);
  await assert.rejects(saveSessionMode(path, "session-0", "full"), /2048/);
  assert.equal(await readFile(path, "utf8"), before);
});

test("input byte limit is enforced and exact-limit reads remain valid", async (t) => {
  const path = await temporaryPreferences(t);
  const overhead = Buffer.byteLength('{"future":""}');
  const exact = JSON.stringify({ future: "x".repeat(MAX_FILE_BYTES - overhead) });
  assert.equal(Buffer.byteLength(exact), MAX_FILE_BYTES);
  await writeFile(path, exact, "utf8");
  assert.deepEqual(loadSessionModesSync(path), {});
  await saveSessionMode(path, "main", "full");
  const tooLarge = `${exact} `;
  await writeFile(path, tooLarge, "utf8");
  assert.throws(() => loadSessionModesSync(path), /size|2 MiB/i);
  await assert.rejects(saveSessionMode(path, "main", "off"), /size|2 MiB/i);
  assert.equal(await readFile(path, "utf8"), tooLarge);
});

test("serialized UTF-8 byte limit rejects growth without touching the original", async (t) => {
  const path = await temporaryPreferences(t);
  const before = JSON.stringify({ future: "字".repeat(Math.floor((MAX_FILE_BYTES - 32) / 3)) });
  assert.ok(Buffer.byteLength(before) <= MAX_FILE_BYTES);
  await writeFile(path, before, "utf8");
  await assert.rejects(saveSessionMode(path, "main", "off"), /size|2 MiB/i);
  assert.equal(await readFile(path, "utf8"), before);
  assert.deepEqual(await readdir(dirname(path)), ["preferences.json"]);
});

test("new directories are private and atomic replacement tightens existing reader permissions", async (t) => {
  const rootPath = await temporaryPreferences(t);
  const path = join(dirname(rootPath), "plugin-data", "manager", "preferences.json");
  await saveSessionMode(path, "main", "off");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
  assert.equal((await stat(dirname(dirname(path)))).mode & 0o777, 0o700);
  await chmod(path, 0o644);
  const before = await stat(path);
  await saveSessionMode(path, "main", "full");
  const after = await stat(path);
  assert.equal(after.mode & 0o777, 0o600);
  assert.notEqual(after.ino, before.ino);
  assert.deepEqual(await readdir(dirname(path)), ["preferences.json"]);
});

test("concurrent choices sharing normalized path aliases preserve every entry", async (t) => {
  const path = await temporaryPreferences(t);
  const alias = join(path, "..", "preferences.json");
  await Promise.all(Array.from({ length: 40 }, (_, i) => saveSessionMode(i % 2 ? alias : path, `choice-${i}`, "off")));
  const loaded = loadSessionModesSync(path);
  assert.equal(Object.keys(loaded).length, 40);
  for (let i = 0; i < 40; i++) assert.equal(loaded[`choice-${i}`], "off");
  assert.deepEqual(await readdir(dirname(path)), ["preferences.json"]);
});

test("mode saves wait for the existing config mutation boundary and preserve UI writes", async (t) => {
  const path = await temporaryPreferences(t);
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let saved = false;
  const uiWrite = withConfigMutation(path, async () => {
    await blocked;
    await writeFile(path, JSON.stringify({ showInputToggle: true, disableMcpRemember: false }), "utf8");
  });
  const modeWrite = saveSessionMode(path, "main", "off").then(() => { saved = true; });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(saved, false);
  } finally {
    release();
    await Promise.all([uiWrite, modeWrite]);
  }
  assert.deepEqual(loadSessionModesSync(path), { main: "off" });
  assert.deepEqual(loadUiPreferencesSync(path), { showInputToggle: true, mcpTools: "all", subagentMode: "full", automationMode: "full" });
});

test("rejected saves do not poison the mutation queue", async (t) => {
  const path = await temporaryPreferences(t);
  await writeFile(path, "[]", "utf8");
  await assert.rejects(saveSessionMode(path, "main", "off"), /preferences/i);
  await writeFile(path, "{}", "utf8");
  await saveSessionMode(path, "main", "off");
  assert.deepEqual(loadSessionModesSync(path), { main: "off" });
});

test("UI preference saves preserve read-only choices and unknown fields", async (t) => {
  const path = await temporaryPreferences(t);
  await writeFile(path, JSON.stringify({
    showInputToggle: true, futureRoot: { keep: 1 }, disableMcpRemember: false,
    subagentMode: "read-only", automationMode: "read-only",
    sessionModes: { main: "off", other: "read-only" },
  }), "utf8");

  await saveUiPreferences(path, { showInputToggle: false });
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored.sessionModes, { main: "off", other: "read-only" });
  assert.equal(stored.subagentMode, "read-only");
  assert.equal(stored.automationMode, "read-only");
  assert.deepEqual(stored.futureRoot, { keep: 1 });
  assert.equal(stored.showInputToggle, false);
  // Only writing the level retires the boolean it replaced.
  assert.equal(stored.disableMcpRemember, false);
  assert.deepEqual(await readdir(dirname(path)), ["preferences.json"]);

  await saveUiPreferences(path, { mcpTools: "off" });
  assert.equal(Object.hasOwn(JSON.parse(await readFile(path, "utf8")), "disableMcpRemember"), false);
  assert.deepEqual(loadSessionModesSync(path), { main: "off", other: "read-only" });
});

test("neither writer repairs a damaged preferences file", async (t) => {
  const path = await temporaryPreferences(t);
  const damaged = '{"sessionModes":{"main":"off"';
  await writeFile(path, damaged, "utf8");
  await assert.rejects(saveUiPreferences(path, { showInputToggle: true }), /unreadable/i);
  await assert.rejects(saveSessionMode(path, "main", "off"), /preferences/i);
  assert.equal(await readFile(path, "utf8"), damaged);
  assert.deepEqual(await readdir(dirname(path)), ["preferences.json"]);
});

test("UI preference saves create a private file and tighten a loosened one", { skip: process.platform === "win32" }, async (t) => {
  const rootPath = await temporaryPreferences(t);
  const path = join(dirname(rootPath), "plugin-data", "manager", "preferences.json");
  await saveUiPreferences(path, { showInputToggle: true });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
  assert.equal((await stat(dirname(dirname(path)))).mode & 0o777, 0o700);
  await chmod(path, 0o644);
  await saveUiPreferences(path, { showInputToggle: false });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("a UI save keeps a prototype-shaped root key as own data", async (t) => {
  const path = await temporaryPreferences(t);
  await writeFile(path, '{"__proto__":{"dummy":true},"showInputToggle":true}', "utf8");
  await saveUiPreferences(path, { mcpTools: "off" });
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.equal(Object.hasOwn(stored, "__proto__"), true);
  assert.deepEqual(stored.__proto__, { dummy: true });
  assert.equal(stored.showInputToggle, true);
  assert.equal(stored.mcpTools, "off");
  assert.equal({}.dummy, undefined);
});
