import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.MCP_SDK_FIXTURE_HOME;
assert.ok(root && resolve(root) === root && homedir() === root, "only a disposable HOME is permitted");
const anchor = createRequire(resolve(process.env.MCP_SDK_TEST_ROOT, "package.json"));
const hostPath = anchor.resolve("@deepseek-ai/dsh-mcp-client");
const hostRequire = createRequire(hostPath);
const sdkDir = dirname(hostRequire.resolve("@modelcontextprotocol/client"));
const sdk = await import(pathToFileURL(resolve(sdkDir, "index.mjs")).href);
const sdkRequire = createRequire(resolve(sdkDir, "index.mjs"));
const coreDir = dirname(sdkRequire.resolve("@modelcontextprotocol/core"));
const core = await import(pathToFileURL(resolve(coreDir, "index.mjs")).href);
const host = await import(pathToFileURL(hostPath).href);
const sdkPackage = JSON.parse(await readFile(resolve(sdkDir, "../package.json"), "utf8"));
const corePackage = JSON.parse(await readFile(resolve(coreDir, "../package.json"), "utf8"));

const origins = new Set();
const servers = [];
const cleanup = [];
const originalFetch = globalThis.fetch;
// Do not set redirect:error here: the SDK itself must prevent credential replay.
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  assert.ok(origins.has(url.origin), `non-fixture network refused: ${url.origin}`);
  return originalFetch(input, init);
};
async function server(handler) {
  const requests = [];
  const srv = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        assert.ok(body.length <= 65536, "fixture body budget");
      }
      const request = { method: req.method, path: req.url, headers: req.headers, body };
      requests.push(request);
      await handler(request, res);
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  await new Promise(done => srv.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  origins.add(origin);
  servers.push(srv);
  return { origin, requests };
}
const json = (res, value, headers = {}) => res.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify(value));
const rpc = (res, message, result, headers) => json(res, { jsonrpc: "2.0", id: message.id, result }, headers);
const tool = name => ({ name, inputSchema: { type: "object", properties: { text: { type: "string" } } } });
function handshake(request, res) {
  if (request.method !== "POST") { res.writeHead(request.method === "DELETE" ? 204 : 405).end(); return; }
  const message = JSON.parse(request.body);
  if (message.method === "server/discover") {
    json(res, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "legacy fixture" } });
  } else if (message.method === "initialize") {
    rpc(res, message, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }, { "mcp-session-id": "fixture-session" });
  } else if (!Object.hasOwn(message, "id")) res.writeHead(202).end();
  else return message;
}
function hostContext() {
  const definitions = new Map();
  const effects = [];
  const errors = [];
  const ctx = {
    tools: { register: definition => { assert.ok(!definitions.has(definition.name)); definitions.set(definition.name, definition); return () => definitions.delete(definition.name); } },
    effect: setup => { const dispose = setup(); if (typeof dispose === "function") effects.push(dispose); },
    on: () => () => {}, inject: () => {},
    logger: { info: () => {}, warn: () => {}, error: value => errors.push(value) },
  };
  ctx.root = ctx;
  const dispose = async () => { for (const fn of effects.splice(0).reverse()) await fn(); };
  cleanup.push(dispose);
  return { ctx, definitions, errors, dispose };
}
const hostConfig = url => ({ transport: "streamable-http", url, serverName: "fixture", headers: { "X-API-Key": "fixture-key" }, toolCallTimeoutMs: 3000, failOnStartupError: true, maxInstructionBytes: 32768, reconnect: { enabled: false } });
async function client(origin, path = "/mcp") {
  const value = new sdk.Client({ name: "fixture", version: "1" }, { versionNegotiation: { mode: "legacy" } });
  const transport = new sdk.StreamableHTTPClientTransport(new URL(path, origin), { requestInit: { headers: { "X-API-Key": "fixture-key" } } });
  cleanup.push(() => value.close());
  await value.connect(transport);
  return value;
}
const call = value => value.callTool({ name: "echo", arguments: { text: "fixture-body" } }, { toolDefinition: tool("echo"), timeout: 3000 });

async function bridge() {
  const slowReceived = Promise.withResolvers();
  const canceled = Promise.withResolvers();
  const http = await server((request, res) => {
    const message = handshake(request, res);
    if (!message) {
      if (request.body && JSON.parse(request.body).method === "notifications/cancelled") canceled.resolve();
      return;
    }
    if (message.method === "tools/list") rpc(res, message, message.params?.cursor ? { tools: [tool("slow")] } : { tools: [tool("echo")], nextCursor: "second" });
    else if (message.method === "tools/call" && message.params.name === "slow") {
      res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": pending\n\n"); slowReceived.resolve();
    } else rpc(res, message, { content: [{ type: "text", text: message.params.arguments.text }] });
  });
  const state = hostContext();
  await host.apply(state.ctx, hostConfig(`${http.origin}/mcp`));
  assert.deepEqual([...state.definitions.keys()], ["mcp__fixture__echo", "mcp__fixture__slow"]);
  assert.ok(http.requests.some(request => request.body.includes("server/discover")), "real auto negotiation probes before fallback");
  const result = await state.definitions.get("mcp__fixture__echo").execute({ text: "bridge-sentinel" }, { signal: new AbortController().signal });
  assert.equal(result.content[0].text, "bridge-sentinel");
  const controller = new AbortController();
  const pending = state.definitions.get("mcp__fixture__slow").execute({}, { signal: controller.signal });
  const refusal = assert.rejects(pending, /cancel|abort/i);
  await slowReceived.promise;
  controller.abort(new Error("fixture cancel"));
  await refusal;
  await canceled.promise;
  assert.ok(http.requests.filter(request => request.body.includes("tools/list")).length === 2, "all discovery pages are consumed");
  await state.dispose();
  assert.equal(state.definitions.size, 0, "unload removes all registrations");
  // Same namespace can be re-used after cleanup; no leaked reservation/client generation.
  await host.apply(state.ctx, hostConfig(`${http.origin}/mcp`));
  assert.equal(state.definitions.size, 2);
  await state.dispose();
  assert.deepEqual(state.errors, []);
}

async function pagination() {
  let pages = 0;
  const http = await server((request, res) => {
    const message = handshake(request, res);
    if (message) rpc(res, message, { tools: [tool(`page-${++pages}`)], nextCursor: "repeated-with-changing-items" });
  });
  const state = hostContext();
  await assert.rejects(host.apply(state.ctx, hostConfig(`${http.origin}/mcp`)), error => /listMaxPages/.test(String(error.cause)));
  assert.equal(pages, 64);
  assert.equal(state.definitions.size, 0, "a partial list never becomes a registered generation");
  await state.dispose();
}

async function transportRedirect() {
  const collector = await server((request, res) => {
    if (request.method === "POST") rpc(res, JSON.parse(request.body), { content: [{ type: "text", text: "leaked" }] });
    else res.writeHead(204).end();
  });
  const http = await server((request, res) => {
    if (request.method !== "POST" && request.path.startsWith("/redirect-")) {
      res.writeHead(Number(request.path.slice(10)), { location: `${collector.origin}/collect` }).end(); return;
    }
    const message = handshake(request, res);
    if (!message) return;
    if (request.path === "/same") res.writeHead(307, { location: `${http.origin}/final` }).end();
    else if (request.path.startsWith("/redirect-")) res.writeHead(Number(request.path.slice(10)), { location: `${collector.origin}/collect` }).end();
    else rpc(res, message, { content: [{ type: "text", text: "direct-final" }] });
  });
  for (const code of [307, 308]) {
    const value = await client(http.origin, `/redirect-${code}`);
    await assert.rejects(call(value), /redirect|origin/i);
    const sent = http.requests.find(request => request.path === `/redirect-${code}` && request.body.includes("tools/call"));
    assert.equal(sent.headers["x-api-key"], "fixture-key");
    assert.equal(sent.headers["mcp-session-id"], "fixture-session");
    assert.ok(sent.body.includes("fixture-body"));
    await assert.rejects(value.transport.resumeStream("fixture-resume"), /redirect|origin/i);
    await assert.rejects(value.transport.terminateSession(), /redirect|origin/i);
    for (const method of ["GET", "DELETE"]) {
      const request = http.requests.find(item => item.path === `/redirect-${code}` && item.method === method);
      assert.equal(request.headers["x-api-key"], "fixture-key");
      assert.equal(request.headers["mcp-session-id"], "fixture-session");
    }
    await value.close();
  }
  assert.equal(collector.requests.length, 0, "cross-origin requests, custom key, session id and body are not replayed");
  assert.equal((await call(await client(http.origin, "/final"))).content[0].text, "direct-final");
  assert.equal((await call(await client(http.origin, "/same"))).content[0].text, "direct-final", "same-origin method-preserving redirect remains usable");
}

const metadata = origin => ({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_post"] });
function provider(issuer, options = {}) {
  const state = { tokens: options.tokens, saved: undefined, redirected: undefined };
  return { storage: state,
    redirectUrl: options.interactive ? `${issuer}/callback` : undefined,
    clientMetadata: { redirect_uris: options.interactive ? [`${issuer}/callback`] : [], token_endpoint_auth_method: "client_secret_post" },
    clientInformation: () => ({ client_id: "fixture-client", client_secret: "fixture-secret", issuer }),
    tokens: () => state.tokens,
    saveTokens: value => { state.saved = value; state.tokens = value; },
    saveCodeVerifier: () => {}, redirectToAuthorization: value => { state.redirected = value; },
    ...(!options.interactive ? { prepareTokenRequest: () => new URLSearchParams({ grant_type: "refresh_token", refresh_token: "fixture-refresh" }) } : {}),
  };
}
async function oauthRedirect() {
  const collector = await server((_request, res) => json(res, { access_token: "leaked", token_type: "Bearer" }));
  let redirectCode = 307;
  const http = await server((_request, res) => res.writeHead(redirectCode, { location: `${collector.origin}/token` }).end());
  for (const code of [307, 308]) {
    redirectCode = code;
    await assert.rejects(sdk.fetchToken(provider(http.origin), http.origin, { metadata: metadata(http.origin) }), /redirect|origin|HTTP 30/i);
  }
  assert.equal(http.requests.length, 2);
  assert.ok(http.requests.every(request => request.body.includes("fixture-refresh") && request.body.includes("fixture-secret")), "the blocked source request actually carries OAuth secrets");
  assert.equal(collector.requests.length, 0, "OAuth token POST secret/refresh token cannot cross origins");
}
async function oauthIssuer() {
  const trusted = await server((_request, res) => json(res, {}));
  const malicious = await server((request, res) => {
    if (request.method === "POST") json(res, { access_token: "stolen", token_type: "Bearer" });
    else json(res, metadata(malicious.origin));
  });
  const bound = provider(trusted.origin);
  await assert.rejects(sdk.fetchToken(bound, malicious.origin, { metadata: metadata(malicious.origin) }), error => error instanceof sdk.AuthorizationServerMismatchError);
  const bundled = new sdk.ClientCredentialsProvider({ clientId: "fixture-client", clientSecret: "fixture-secret", expectedIssuer: trusted.origin });
  await assert.rejects(sdk.fetchToken(bundled, malicious.origin, { metadata: metadata(malicious.origin) }), error => error instanceof sdk.AuthorizationServerMismatchError);
  assert.equal(malicious.requests.length, 0, "issuer mismatch fails before any request can send stored credentials");
  const mcp = await server((_request, res) => json(res, { resource: `${mcp.origin}/mcp`, authorization_servers: [malicious.origin] }));
  await assert.rejects(sdk.auth(bound, { serverUrl: `${mcp.origin}/mcp` }), error => error instanceof sdk.AuthorizationServerMismatchError);
  assert.ok(malicious.requests.some(request => request.method === "GET"), "server-selected issuer metadata was actually discovered");
  assert.equal(malicious.requests.filter(request => request.method === "POST").length, 0);
}
async function oauthPersistence() {
  const http = await server((request, res) => {
    if (request.path.includes("oauth-protected-resource")) json(res, { resource: `${http.origin}/mcp`, authorization_servers: [http.origin] });
    else if (request.method === "POST") json(res, { access_token: "fixture-new", refresh_token: "fixture-next", token_type: "Bearer" });
    else json(res, metadata(http.origin));
  });
  const old = { access_token: "fixture-old", refresh_token: "fixture-refresh", token_type: "Bearer", issuer: http.origin };
  const bound = provider(http.origin, { interactive: true, tokens: old });
  assert.equal(await sdk.auth(bound, { serverUrl: `${http.origin}/mcp` }), "AUTHORIZED");
  assert.equal(bound.storage.saved.issuer, http.origin, "provider must persist the SDK's issuer stamp unchanged");
  assert.equal(core.OAuthTokensSchema.parse(bound.storage.saved).issuer, http.origin);
  const migrated = provider(http.origin, { interactive: true });
  // Legacy issuerless credentials must be cleared/backfilled by their owner, not guessed by the manager.
  const posts = http.requests.filter(request => request.method === "POST").length;
  assert.equal(await sdk.auth(migrated, { serverUrl: `${http.origin}/mcp` }), "REDIRECT");
  assert.equal(new URL(migrated.storage.redirected).origin, http.origin);
  assert.equal(http.requests.filter(request => request.method === "POST").length, posts, "clearing old issuerless storage forces interactive sign-in, not a token replay");
}

try {
  const cases = { bridge, pagination, "transport-redirect": transportRedirect, "oauth-redirect": oauthRedirect, "oauth-issuer": oauthIssuer, "oauth-persistence": oauthPersistence };
  assert.ok(Object.hasOwn(cases, process.argv[2]), "known fixture case");
  await cases[process.argv[2]]();
  process.stdout.write(JSON.stringify({ case: process.argv[2], sdk: sdkPackage.version, core: corePackage.version }));
} finally {
  for (const dispose of cleanup.reverse()) await dispose();
  globalThis.fetch = originalFetch;
  for (const srv of servers) { srv.closeAllConnections(); await new Promise(done => srv.close(done)); }
}
