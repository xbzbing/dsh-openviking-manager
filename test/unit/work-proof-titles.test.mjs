import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveWorkProofSessionTitles,
  workProofDshSessionId,
  workProofTitleServicesOf,
} from "../../lib/work-proof-titles.js";

test("only OpenViking's dsh-prefixed ids map back to DSH session ids", () => {
  assert.equal(workProofDshSessionId("dsh-session-abc"), "session-abc");
  assert.equal(workProofDshSessionId("session-abc"), undefined);
  assert.equal(workProofDshSessionId("dsh-"), undefined);
});

test("resolves live and cold session titles from the host projections", async () => {
  const live = { id: "session-live" };
  const liveHeader = { id: "session-live", version: 4 };
  const coldHeader = { id: "session-cold", version: 3 };
  const calls = [];
  const titles = await resolveWorkProofSessionTitles(
    ["dsh-session-live", "dsh-session-cold", "dsh-session-missing", "not-a-dsh-session"],
    {
      sessionQuery: {
        listSessions: async () => [
          { header: liveHeader, live: true },
          { header: coldHeader, live: false },
          { header: { id: "session-unrelated" }, live: false },
        ],
      },
      sessions: { get: (id) => (id === "session-live" ? live : undefined) },
      sessionProjections: {
        getProjections(session, keys) {
          assert.equal(session, live);
          assert.deepEqual(keys, ["title"]);
          calls.push("live");
          return { asOfSeq: 3, values: { title: "  排查报表  " }, meta: {} };
        },
        getProjectionsFromCache(header, keys, options) {
          assert.deepEqual(keys, ["title"]);
          assert.deepEqual(options, { acceptLowerFormatVersion: true });
          calls.push(`cache:${header.id}`);
          return header.id === "session-cold" ? { asOfSeq: 2, values: { title: "核对召回" }, meta: {} } : undefined;
        },
      },
    },
  );
  assert.deepEqual([...titles], [
    ["dsh-session-live", "排查报表"],
    ["dsh-session-cold", "核对召回"],
  ]);
  assert.deepEqual(calls, ["live", "cache:session-cold"]);
});

test("a failed or empty title never hides another title or throws", async () => {
  const titles = await resolveWorkProofSessionTitles(
    ["dsh-session-broken", "dsh-session-empty", "dsh-session-fallback", "dsh-session-cached"],
    {
      sessionQuery: {
        listSessions: async () => [
          { header: { id: "session-broken" } },
          { header: { id: "session-empty" } },
          { header: { id: "session-fallback" } },
          { header: { id: "session-cached" } },
        ],
      },
      sessions: { get: id => ({ id }) },
      sessionProjections: {
        getProjections(session) {
          if (session.id === "session-broken") throw new Error("title unit stopped");
          if (session.id === "session-empty") return { values: { title: "   " } };
          if (session.id === "session-fallback") return { values: { title: 42 } };
          return { values: { title: "live title" } };
        },
        getProjectionsFromCache(header) {
          if (header.id === "session-cached") return { values: { title: "cached title" } };
          return undefined;
        },
      },
    },
  );
  assert.deepEqual([...titles], [["dsh-session-cached", "live title"]]);
});

test("a session whose live title snapshot errored may use its cached title", async () => {
  const titles = await resolveWorkProofSessionTitles(["dsh-session-a"], {
    sessionQuery: { listSessions: async () => [{ header: { id: "session-a" } }] },
    sessions: { get: () => ({ id: "session-a" }) },
    sessionProjections: {
      getProjections: () => ({ values: {}, error: new Error("stopped") }),
      getProjectionsFromCache: () => ({ values: { title: "cached title" } }),
    },
  });
  assert.deepEqual([...titles], [["dsh-session-a", "cached title"]]);
});

test("missing services, listing failures and malformed records yield untitled data", async () => {
  assert.deepEqual([...await resolveWorkProofSessionTitles(["dsh-session-a"], {})], []);
  assert.deepEqual([...await resolveWorkProofSessionTitles(["dsh-session-a"], {
    sessionQuery: { listSessions: async () => { throw new Error("storage unavailable"); } },
  })], []);
  assert.deepEqual([...await resolveWorkProofSessionTitles(["dsh-session-a"], {
    sessionQuery: { listSessions: async () => [null, { header: null }, { header: { id: 7 } }, { header: { id: "session-a" } }] },
    sessionProjections: {},
  })], []);
});

test("reflection reads optional services without making any a hard dependency", () => {
  const query = { listSessions: async () => [] };
  const services = workProofTitleServicesOf({
    reflect: {
      get(name) {
        if (name === "sessionQuery") return query;
        if (name === "sessions") throw new Error("service unavailable");
        return undefined;
      },
    },
  });
  assert.equal(services.sessionQuery, query);
  assert.equal(services.sessions, undefined);
  assert.equal(services.sessionProjections, undefined);
  assert.deepEqual(workProofTitleServicesOf({}), {
    sessionQuery: undefined,
    sessionProjections: undefined,
    sessions: undefined,
  });
});
