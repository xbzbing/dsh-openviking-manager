import { createServer } from "node:http";
import { build } from "esbuild";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";

const root = fileURLToPath(new URL("../../", import.meta.url));
let script;
test.beforeAll(async () => {
  // Test-only prop-switch harness around the real component; no production
  // entry or compiled artifact is overwritten to enable the scenario.
  const result = await build({
    stdin: { resolveDir: root, sourcefile: "toggle-session-harness.tsx", loader: "tsx", contents: [
      'import { useState } from "react";',
      'import { createRoot } from "react-dom/client";',
      'import { OpenVikingToggle } from "./src/client/ov-toggle.tsx";',
      'import { createTranslation } from "./src/client/i18n.ts";',
      'function Harness() { const [id, setId] = useState("A"); return <>',
      '<button onClick={() => setId("B")}>Switch session</button>',
      '<OpenVikingToggle sessionId={id} t={createTranslation("en")} />',
      '</>; }',
      'createRoot(document.getElementById("root")).render(<Harness />);',
    ].join("\n") },
    // The shell provides the platform primitives; this harness has no shell,
    // so the same shim the shipped standalone bundle uses stands in.
    alias: { "@deepseek-ai/dsh-client-ui-primitives": join(root, "src/client/primitives.shim.tsx") },
    bundle: true, write: false, jsx: "automatic", platform: "browser", format: "iife",
  });
  script = result.outputFiles[0].text;
});

function latch() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

/** Resolves the pill's aria-describedby target: a visually hidden copy of the
 * hint, so the reason is reachable without the native title tooltip. */
async function describedReason(toggle) {
  return toggle.evaluate((element) => {
    const id = element.getAttribute("aria-describedby");
    return id ? document.getElementById(id)?.textContent ?? "" : "";
  });
}

async function fixture({ holdGet = false, holdPut = false, wrongSession = false, secondEnabled = true } = {}) {
  const getArrived = latch(), putArrived = latch(), releaseGet = latch(), releasePut = latch();
  const getFinished = latch(), putFinished = latch();
  const states = new Map([["A", "full"], ["B", secondEnabled ? "full" : "off"]]);
  const writes = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/") return res.writeHead(200, { "content-type": "text/html" }).end('<div id="root"></div><script src="/app.js"></script>');
    if (url.pathname === "/app.js") return res.writeHead(200, { "content-type": "application/javascript" }).end(script);
    if (!url.pathname.endsWith("/session-toggle")) return res.writeHead(404).end();
    let id;
    if (req.method === "PUT") {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      id = body.sessionId; writes.push(body); putArrived.resolve();
      if (holdPut) await releasePut.promise;
      states.set(id, body.mode ?? (body.enabled ? "full" : "off"));
    } else {
      id = url.searchParams.get("sessionId");
      if (id === "A") { getArrived.resolve(); if (holdGet) await releaseGet.promise; }
    }
    res.writeHead(200, { "content-type": "application/json" });
    const mode = states.get(id);
    res.end(JSON.stringify({ ok: true, value: { sessionId: wrongSession ? "foreign" : id, enabled: mode !== "off", mode, available: true } }));
    if (req.method === "PUT") putFinished.resolve(); else if (id === "A") getFinished.resolve();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`, states, writes,
    getArrived, putArrived, releaseGet, releasePut, getFinished, putFinished,
    close: async () => {
      releaseGet.resolve(); releasePut.resolve();
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections(); await closed;
    },
  };
}

test("a delayed GET from the previous session cannot overwrite the current session", async ({ page }) => {
  const f = await fixture({ holdGet: true, secondEnabled: false });
  try {
    await page.goto(f.url); await f.getArrived.promise;
    await page.getByRole("button", { name: "Switch session" }).click();
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    await expect(toggle).toHaveAttribute("aria-disabled", "false"); await expect(toggle).toHaveAttribute("data-mode", "off");
    f.releaseGet.resolve(); await f.getFinished.promise;
    await expect(toggle).toHaveAttribute("data-mode", "off");
    await expect(toggle).toHaveAttribute("data-ovm-tip", /is off/);
    await expect(toggle).not.toHaveAttribute("title");
  } finally { await f.close(); }
});

test("a previous session's delayed PUT never changes the new session's UI or policy", async ({ page }) => {
  const f = await fixture({ holdPut: true });
  try {
    await page.goto(f.url);
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    await expect(toggle).toHaveAttribute("aria-disabled", "false");
    await toggle.click();
    await page.getByRole("menuitem", { name: "Off", exact: true }).click();
    await f.putArrived.promise;
    await page.getByRole("button", { name: "Switch session" }).click();
    await expect(toggle).toHaveAttribute("aria-disabled", "false"); await expect(toggle).toHaveAttribute("data-mode", "full");
    f.releasePut.resolve(); await f.putFinished.promise;
    await expect(toggle).toHaveAttribute("data-mode", "full");
    expect(f.states.get("B")).toBe("full"); expect(f.writes).toEqual([{ sessionId: "A", mode: "off" }]);
  } finally { await f.close(); }
});

test("a response for a different session cannot establish toggle availability", async ({ page }) => {
  const f = await fixture({ wrongSession: true });
  try {
    await page.goto(f.url);
    const toggle = page.getByRole("button", { name: "Toggle OpenViking memory for this session" });
    await expect(toggle).toHaveAttribute("aria-disabled", "true"); await expect(toggle).toHaveAttribute("data-mode", "unknown");
    // A response for another session is a read we could not complete, not a
    // server claim that the gate is gone.
    expect(await describedReason(toggle)).toMatch(/Could not read/);
    expect(await describedReason(toggle)).not.toMatch(/unavailable/);
    await expect(toggle).not.toHaveAttribute("title");
    expect(f.writes).toEqual([]);
  } finally { await f.close(); }
});
