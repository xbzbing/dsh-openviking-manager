import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makeManagerRoutes } from "../../lib/manager-api.js";
import {
  reloadSessionModesAfterSave,
  SessionAdmissionRegistry,
  SessionModeRuntimeUnconfirmedError,
} from "../../lib/session-admission-state.js";
import { isSessionOpenVikingEnabled } from "../../lib/session-toggle.js";

test("a post-save runtime reload failure is reported as saved but unconfirmed", () => {
  assert.equal(reloadSessionModesAfterSave(() => 41), 41, "a readable table returns normally");
  const cause = new Error("preferences became unreadable");
  let caught;
  try {
    reloadSessionModesAfterSave(() => { throw cause; });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof SessionModeRuntimeUnconfirmedError);
  assert.match(caught.message, /saved, but the runtime admission state could not be confirmed/i);
  assert.match(caught.message, /fail-closed read-only/i);
  assert.equal(caught.cause, cause, "the original read failure stays diagnosable");
});

test("an unconfirmed post-save reload rejects the update without flipping the runtime toggle", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-admission-persist-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessionId = `unconfirmed-${process.pid}-${Date.now()}`;
  // The fallback models the manager's fail-closed latch after a bad read.
  const admission = new SessionAdmissionRegistry(() => true, () => undefined,
    () => ({ mode: "read-only", reason: "preferences-unavailable", canRead: true, canWrite: false }));
  const routes = makeManagerRoutes({
    ovcliPath: join(directory, "ovcli.conf"),
    ovconfPath: join(directory, "ov.conf"),
    sessionGateStatus: () => ({ available: true, kind: "flow" }),
    sessionAdmission: {
      get: id => admission.forEvent(id, "agent/created"),
      preview: (id, mode) => admission.preview(id, mode),
      readOnlyAvailable: () => true,
      setMode: async () => { throw new SessionModeRuntimeUnconfirmedError(new Error("read-back failed")); },
    },
    env: { DSH_HOME: join(directory, "dsh") },
  });
  const route = routes.find(candidate => candidate.path.endsWith("/session-toggle"));
  assert.ok(route);
  const req = Readable.from([Buffer.from(JSON.stringify({ sessionId, mode: "off" }))]);
  Object.assign(req, {
    method: "PUT",
    url: `${route.path}?sessionId=${encodeURIComponent(sessionId)}`,
    headers: { host: "127.0.0.1", "content-type": "application/json" },
  });
  let text = "", status;
  const res = { setHeader() {}, writeHead(code) { status = code; }, end(value) { text += value; } };
  await route.handler(req, res);
  const body = JSON.parse(text);
  // 409 with its own code: the write is durable, only the runtime is unknown.
  assert.equal(status, 409);
  assert.equal(body.ok, false);
  assert.equal(body.code, "session-mode-unconfirmed");
  assert.match(body.error, /saved, but the runtime admission state could not be confirmed/i);
  assert.equal(isSessionOpenVikingEnabled(sessionId), true, "a failed confirmation must not be acknowledged as a new runtime mode");
});
