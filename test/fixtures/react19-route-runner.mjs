import { createServer } from "node:http";
import fs from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installRouteFileGuard } from "./react19-route-guard.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const initialHome = process.env.HOME;
process.once("message", async ({ directory, workspace, configPath, preferencesPath, env, script, productionClient }) => {
  try {
    const guard = installRouteFileGuard(directory, root);
    const probe = join(directory, "..", `react19-rejected-${basename(directory)}`);
    let rejectedProbe = false;
    try { fs.writeFileSync(probe, "must never reach disk"); }
    catch (error) { rejectedProbe = error.code === "REACT19_FIXTURE_FILE_ESCAPE"; }
    if (!rejectedProbe || guard.violations.length !== 1) throw new Error("Route fixture guard did not reject the outside-write probe");
    guard.violations.length = 0;
    const { makeManagerRoutes } = await import(join(root, "lib/manager-api.js"));
    const { resolveMemoryAdmission } = await import(join(root, "lib/session-admission.js"));
    const { stateDir } = await import(join(root, "node_modules/@openviking/dsh-memory-plugin/shared/workspace-identity.mjs"));
    if (stateDir(env) !== env.OPENVIKING_STATE_DIR) throw new Error("Official state dir escaped its explicit fixture override");
    const modes = new Map(), requests = [];
    let restarts = 0;
    const routes = new Map(makeManagerRoutes({
      ovcliPath: configPath, ovconfPath: env.OPENVIKING_CONFIG_FILE, env, preferencesPath,
      restartMemoryPlugin: async () => { restarts++; return { restarted: true, count: 1 }; },
      sessionGateStatus: () => ({ available: true, kind: "flow" }),
      sessionAdmission: {
        get: sessionId => resolveMemoryAdmission({ requestedMode: modes.get(sessionId) }),
        preview: (_sessionId, requestedMode) => resolveMemoryAdmission({ requestedMode }),
        setMode: async (sessionId, mode) => { modes.set(sessionId, mode); },
        readOnlyAvailable: () => true,
      },
    }).map(route => [route.path, route.handler]));
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/") return res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><html lang="en"><body><div id="root"></div><script src="/app.js"></script>' + (productionClient ? '<script src="/client.js"></script>' : '') + '</body></html>');
      if (url.pathname === "/app.js") return res.writeHead(200, { "content-type": "application/javascript" }).end(script);
      if (url.pathname === "/client.js") return res.writeHead(200, { "content-type": "application/javascript" }).end(productionClient);
      requests.push({ path: url.pathname, method: req.method, cwd: url.searchParams.get("cwd") });
      if (url.searchParams.get("cwd") !== workspace) return res.writeHead(400).end("Fixture API requests require an explicit owned workspace");
      const handler = routes.get(url.pathname);
      if (handler) return handler(req, res);
      res.writeHead(404).end();
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    process.send({ type: "ready", url: `http://127.0.0.1:${server.address().port}` });
    process.on("message", message => {
      if (message.type === "inspect") {
        const cachePaths = fs.existsSync(env.OPENVIKING_STATE_DIR) ? fs.readdirSync(env.OPENVIKING_STATE_DIR).filter(name => /^ws-identity-.*\.json$/.test(name)).map(name => join(env.OPENVIKING_STATE_DIR, name)) : [];
        process.send({ type: "snapshot", id: message.id, value: {
          restarts, modes: Object.fromEntries(modes), requests, writes: guard.writes, violations: guard.violations,
          stateDir: stateDir(env), cachePaths,
          cacheIdentities: cachePaths.map(path => JSON.parse(fs.readFileSync(path, "utf8")).identity),
          rejectedProbe, homeUnchanged: process.env.HOME === initialHome,
        } });
      }
      if (message.type === "close") {
        server.closeAllConnections(); server.close(() => process.exit(guard.violations.length ? 1 : 0));
      }
    });
  } catch (error) {
    process.send({ type: "error", message: error.message });
    process.exitCode = 1;
    process.disconnect();
  }
});
