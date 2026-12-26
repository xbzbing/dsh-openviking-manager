import { createServer } from "node:http";
import { apply } from "../../lib/index.js";
import { resolvedOpenVikingAdapter as adapter } from "../../lib/openviking-gate.js";

const routes = [];
const cleanups = [];
const runtime = { name: "openviking-memory", fibers: [{ state: 2 }] };
apply({
  registry: { get: key => key === adapter.plugin ? runtime : undefined, forEach: visit => visit(runtime) },
  webServer: { register(route) { routes.push(route); return () => {}; } },
  effect(setup) { const cleanup = setup(); if (cleanup) cleanups.push(cleanup); },
  on: () => () => {}, tools: { guard: () => () => {} },
});
const route = routes.find(item => item.path.endsWith("/work-proof"));
const server = createServer(route.handler);
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
process.send({ url: `http://127.0.0.1:${server.address().port}${route.path}` });
process.on("message", async command => {
  if (command === "capture") {
    await adapter.host.observe({ nativeSessionId: "only-on-b", sessionId: "dsh-only-on-b", stage: "turnEnd" },
      { capture: { sent: 3, queued: 1, failed: 0, held: 0 } });
    process.send({ recorded: true });
  } else if (command === "close") {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    for (const cleanup of cleanups.reverse()) await cleanup();
    process.disconnect();
  }
});
