# dsh-openviking-manager

English | [简体中文](README.md)

![OpenViking Manager](docs/assets/banner-en.png)

`dsh-openviking-manager` is a DSH Web UI plugin for managing an existing OpenViking service connection, user keys, and local configuration diagnostics, plus a per-session OpenViking memory toggle. It manages client configuration and enablement only; memory synchronization, commit, and recall remain the responsibility of the official [`@openviking/dsh-memory-plugin`](https://www.npmjs.com/package/@openviking/dsh-memory-plugin).

OpenViking is an **open-source context database from Volcengine, purpose-built for AI agents**, solving long-context, memory, and knowledge-base management for agents. It requires deploying the corresponding server; because the service supports remote access and account isolation, it also serves as a remote memory hub shared across devices and sessions. This plugin only adds a configuration UI for OpenViking, to make the local client configuration easier to manage.

See the official documentation for installing and configuring OpenViking: [DeepSeek Harness Memory Bundle](https://docs.openviking.ai/en/agent-integrations/17-dsh)

## Install

```bash
# Install the official OpenViking plugin
dsh plugin --profile web add @openviking/dsh-memory-plugin@latest
# Install the configuration manager
dsh plugin --profile web add dsh-openviking-manager@latest
```

A fresh install (the package name is not yet a dependency of the profile) is usable immediately under the default `web` profile: HMR is on, so neither a restart nor a page refresh is needed. Only updating an already-installed package of the same name, or a profile with HMR off (headless / SDK / ACP), requires restarting `dsh web`. The `openviking-manager` configuration page then appears on the DSH plugins page.

You can also install a GitHub Release asset directly — pre-releases ship only there, never to npm:

```bash
dsh plugin --profile web add https://github.com/xbzbing/dsh-openviking-manager/releases/download/<TAG>/dsh-openviking-manager-<VERSION>.tgz
```

`lib/` is not committed, so `dsh plugin --profile web add github:xbzbing/dsh-openviking-manager` is not supported: a git install hands over a source tree with no build output, and the plugin will not load.

## Features

- Read, import, and atomically update `~/.openviking/ovcli.conf`.
- Preserve an existing `user_key`; the browser receives a masked value only.
- Check OpenViking `/health`, `/ready`, and authenticated user identity.
- Detect malformed JSON and unsafe `ovcli.conf` permissions; offer a confirmed local permission repair.
- Local discovery reads non-sensitive `~/.openviking/ov.conf` state, such as authentication mode and root-key availability. `ovcli.conf` always takes precedence.
- Temporarily use a `root_api_key` with the official Admin API to list accounts/users, create accounts/users, and rotate a user key.
- Derive the Studio URL as `<endpoint>/studio`; users can override it for a reverse proxy.
- Per-session OpenViking toggle: an "OpenViking" pill on the left of the conversation input toolbar (each session is on by default). The pill itself is hidden by default; show it from the "Composer pill" card on the configuration page. Hiding it does not turn memory off. Turning a session off blocks new context, memory writes/client commits and `mcp__openviking__*` calls from subsequent disabled steps; it does not revoke admitted work, offline queues or server auto-commit. An unavailable adapter disables the button explicitly rather than falsely claiming memory is off.
- MCP `remember` switch (**blocked by default**): the "MCP remember" card blocks the agent's explicit `mcp__openviking__remember` calls by default, because the tool takes no peer argument and therefore writes to the user-level space where it can mix projects' memories. Blocking removes the tool from every session's tool list (not just rejects calls); automatic capture still writes to the session's project peer. The card can allow the tool again. The setting applies to every session and lives in this plugin's own `preferences.json`.
- Memory isolation switch "Disallow sharing memories across topics": writes the official `plugin.recallPeerScope` key in `ovcli.conf` and is **on by default** — on the first config-page load, when the file does not define the key yet, the plugin default pins `actor` once and reloads, so out of the box memories are isolated per topic; turning it off writes back the official default `all` to allow cross-topic sharing. The official memory plugin **reloads automatically** after saving so the change applies immediately (the card warns about the reload and its side effects up front, and reports the outcome on the status line). The user-level profile injection and shared resources are not affected by this switch. Workspace configuration such as `.openviking/config.json` is managed by the user; this plugin reads and displays it (including `peer.id` and `peer.source`), but never writes it.
- A memory isolation rule: the "Memory isolation rule" card decides which directories count as one project. The default is repository first, then the directory, so clones share and directories outside git stay separate; the official `git` preset is one click away. A repository can declare `peer.source` itself, in which case the card is read-only and names the workspace layer.
- Recall tuning: adjust the official plugin's automatic recall from the same page — `scoreThreshold` (recall score threshold: this plugin defaults to 0.5, the official default is 0.35), `recallLimit` (maximum injected items, official default 10), `recallQueryExpansion` (query expansion: this plugin defaults to off, the official default is auto), `recallExcludeUris` (URI subtrees that are never recalled, handy for boilerplate directory files such as skills or resources indexes), `recallEventsDecayProtection` (how long event memories keep their score: the official dsh default is `30d`, `off` disables protection, empty restores the default), `timeoutMs` (request timeout: this plugin defaults to 15000ms, the official dsh default is 10000) and `recallContextTimeoutMs` (recall search timeout: official default 0 = derive from the request timeout and the expansion/rewrite floor). When the backend's search/rerank hangs, lowering these two timeouts lets recall fail fast instead of stalling the whole turn (session-aware search has a 15s/45s floor, so only a positive `recallContextTimeoutMs` shortens it). Key names and value domains come straight from the official config-schema; only `plugin.dsh` is written and every other key, including the shared `plugin` section used by other harnesses, is preserved (restoring a knob to stock removes the same key from the shared section so a residual value cannot keep pinning it). The threshold, the expansion and the request timeout carry a **product default**: the first config-page load writes them when the file does not define them and reloads, the same mechanism the isolation switch uses. Clearing a field returns that knob to its default, while the remaining keys are removed to restore the official default. `OPENVIKING_*` environment variables outrank the file, so an overridden field is read-only and shows a warning. Saving reloads the official memory plugin automatically, exactly like the isolation switch.
- Actor peer id (advanced, **empty by default**): writes the official `plugin.peerId` key in `ovcli.conf` to declare which peer (topic) this DSH process belongs to. It is different from the isolation switch — `recallPeerScope` sets only the recall *range*, while the peer id sets *which* peer you are:
  - **Empty (recommended, multi-repository setup)**: the official plugin derives a peer from each session's workspace git identity, so every repository automatically becomes its own topic with recall across sessions inside it, and no per-repository configuration is needed. **When one DSH instance works across multiple repositories, keep this empty** — the `OpenViking MCP: actor-scoped recall needs an explicit peer id ...` log line is expected then and can be ignored: it only affects the manual MCP tools (which fall back to broad cross-peer recall), not the automatically injected, isolated memories.
  - **Set**: every session in this process is pinned to this one peer and the automatic per-repository derivation is overridden. Use it only when one DSH instance serves a single repository, or when you deliberately want several repositories to share one topic; once set, the manual MCP tools scope to this peer and the log line disappears. The "Fill from current repository" button derives the peer id from the current repository's git remote via the official workspace-identity logic. Clearing the field removes `plugin.peerId` and restores automatic derivation. `OPENVIKING_PEER_ID`, and a top-level `actor_peer_id`/`peer_id` credential in `ovcli.conf`, outrank this file: when either is in effect the field is read-only with a warning (this plugin does not edit the top-level credential key). Saving reloads the official memory plugin automatically as well.
- Follow the DSH system language setting with Simplified Chinese and English UI dictionaries.

## Screenshots

| In DSH | Recovery and initialization |
| :---: | :---: |
| ![openviking-manager in the DSH plugins page](docs/assets/screenshots/en/01-plugin-list.png) | ![Recover or initialize access: list accounts](docs/assets/screenshots/en/03-recovery-accounts.png) |
| ![Plugin page: connection configuration and verification](docs/assets/screenshots/en/02-configuration.png) | ![Recover or initialize access: create user](docs/assets/screenshots/en/04-create-user.png) |

Screenshots are captured from an isolated DSH instance by `npm run screenshots`; the Simplified Chinese set lives in [README.md](README.md).

## Security boundaries

- `root_api_key` is used only for the current browser form and a same-origin management request. It is never written to `ovcli.conf`; the form is cleared after creation or key rotation succeeds.
- An existing `user_key` is read locally by the server and never returned to the browser in plaintext. Connection verification works without exposing that key.
- Management routes accept only a Host this server actually answers for (loopback plus the bound origin), require a matching Origin when one is sent, use `no-store` responses, and do not log authorization headers. A reverse-proxy deployment can add its public host through `DSH_OPENVIKING_MANAGER_ALLOWED_HOSTS`. Changing the endpoint origin clears the stored user key instead of forwarding it to the new server.
- Toggle state lives only in plugin process memory; restarting DSH resets every session to the default (on).
- The composer pill visibility and the MCP `remember` switch are this plugin's own preferences, stored in `$DSH_HOME/plugin-data/dsh-openviking-manager/preferences.json` (default `~/.dsh`), never in `ovcli.conf`. The remember switch hides the tool from the current sessions' tool lists immediately after saving (new sessions apply it at creation) and is reloaded from that file on restart.
- Turning a session off only affects subsequent agent steps: context already injected into history remains. It does not revoke admitted work, the shared offline queue or server auto-commit, so another enabled session may still replay earlier writes. With debug enabled the official plugin may still log a skip. This plugin does not start, stop, or reconfigure the OpenViking server, and does not replace the official memory plugin.
- The sharing switch only writes the officially declared `plugin.recallPeerScope` key and preserves every unknown key in `ovcli.conf`. The automatic reload after saving goes through the host's public Cordis mechanisms so the official plugin re-reads its configuration; it never modifies official code. Side effects (disclosed on the card): one final commit/archive pass over open sessions and a brief MCP tool rebuild. If the automatic reload does not complete, the status line reports it; when the official plugin is not loaded, the page asks you to restart the DSH instance manually. The `OPENVIKING_RECALL_PEER_SCOPE` environment variable outranks every file and shows an override warning on the page.
- Recall tuning writes only the officially declared `scoreThreshold`, `recallLimit`, `recallQueryExpansion`, `recallExcludeUris`, `recallEventsDecayProtection`, `timeoutMs` and `recallContextTimeoutMs` keys. Keys come from the official config-schema; `recallEventsDecayProtection` is additionally checked against the server's duration syntax and the official loader's `off` sentinel, so an out-of-range or malformed request is rejected without touching the file, and every other key in `ovcli.conf` (credentials included) is preserved. The product defaults (`scoreThreshold` 0.5, `recallQueryExpansion` off, `timeoutMs` 15000) only write an official key on the first config-page load — they never redefine the official default, so a file or environment value still wins and a keyless file behaves officially until it is initialised. `OPENVIKING_SCORE_THRESHOLD`, `OPENVIKING_RECALL_LIMIT`, `OPENVIKING_RECALL_QUERY_EXPANSION`, `OPENVIKING_RECALL_EXCLUDE_URIS`, `OPENVIKING_RECALL_EVENTS_DECAY_PROTECTION`, `OPENVIKING_TIMEOUT_MS` and `OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS` outrank the file, so an overridden field is read-only and shows a warning.
- Actor peer id writes only the officially declared `plugin.peerId` key (clearing its `peer_id` alias and any `plugin.dsh` override), and preserves every unknown key and the top-level credentials in `ovcli.conf`. Validation rejects only clearly invalid input (out-of-range length or a non-official charset) and does not stand in for the server's own sanitisation. Clearing the field removes the key and restores the official per-session git-identity derivation (it never redefines the official default); this plugin **does not edit** the top-level `actor_peer_id`/`peer_id` credential key and only shows a read-only warning when one is in effect. `OPENVIKING_PEER_ID` outranks the file. "Fill from current repository" derives only through the official `shared/workspace-peer.mjs` without reimplementing the rules, and yields an empty suggestion rather than an error when the official package is absent or the directory is outside a git repository. For multi-repository memory isolation this field **should stay empty**, and the OpenViking MCP log about a missing explicit peer id can be ignored.

## Requirements

- Node.js `>= 22`
- DSH `>= 0.1.6-alpha.2 < 0.3.0-0`
- A reachable OpenViking service
- Official `@openviking/dsh-memory-plugin`: test baseline `1.0.0`, plus a real isolated `0.5.44` compatibility case. The session toggle accepts the complete runtime interface in `0.5.29–0.5.44` or the source-fingerprinted `1.0.0`; unknown versions/interfaces are not claimed compatible. Official `1.0.0` itself requires DSH `>= 0.1.7-rc.2 < 1.0.0-0`.

## Session-toggle adaptation for official plugin 1.0.0

- `1.0.0` removed the old `runtime.mjs` and uses a shared flow. The gate uses the inspected `host.read`/`read.skip` **internal compatibility seam**, not a public official API; older versions keep the runtime gate. A version, consumer fingerprint, Cordis module callback identity or wrapper-health mismatch makes the composer pill say the session toggle is unavailable and reject changes rather than claim memory is off. Returning focus to the page rechecks its status.
- Startup/end use the live session policy; prompts, capture and compaction use the active step snapshot, falling back to the live value outside a step. Mid-step changes do not alter admitted work; resumed startup cannot bypass a disabled session.
- After skipped startup or compaction while disabled, the next admitted user prompt passes an official `read.compaction` revision to refresh the profile. The official flow still owns reading, injection, persistence and failed-profile retries. The manager writes no hook state, fabricates no compaction events and implements no recall. Ordinary later prompts do not reread the profile.
- An existing agent's next prompt also refreshes after official reload. This change does not fix official `1.0.0`'s separate limitation that reload does not register new end callbacks for existing agents, and does not treat reload as automatically restarting every agent.
- Automation runs the real official flow/entry with temporary HTTP, HOME and state directories; `npm run check` remains the full gate. The legacy fixture is read from the fixed `0.5.44` npm tarball with SHA-512 verification, without install scripts or access to the user's server. The test baseline needs Cordis `4.0.4` for the official minimum DSH peer. No real-profile/Desktop acceptance is claimed from isolated tests.

## Server compatibility

This plugin writes only the `plugin` section of `ovcli.conf` and calls only the data-plane `/health`, `/ready` and `/api/v1/system/status` endpoints plus the Admin `accounts`/`users`/`key` endpoints. It relies on no removed or deprecated endpoint, so the breaking changes in OpenViking server v0.4.22 (removal of the session `used` report, deprecation of `/admin/accounts/{id}/settings` and `/admin/agent-evolution`, the restructured `skills/find` response, and so on) need no adaptation here.

The one semantic change worth noting (v0.4.22 #5358): the local vector engines (`vectordb.backend = local`/`cuvs`) map pure cosine scores from `[-1,1]` to `(cos + 1) / 2`, i.e. `[0,1]`. Ranking is unchanged, existing indexes need no rebuild, and a server downgrade restores raw scores — but **thresholds are not adjusted automatically**. This plugin's `scoreThreshold` default (0.5) and the official default (0.35) are passed through verbatim as the server's `score_threshold`/`min_score`, so after the mapping the same threshold admits more weak matches:

| Threshold | Old domain ([-1,1]) means | New domain ([0,1]) means |
| --- | --- | --- |
| 0.35 (official default) | `cos ≥ 0.35` | `cos ≥ -0.3` |
| 0.5 (this plugin's default) | `cos ≥ 0.5` | `cos ≥ 0` |
| 0.75 | `cos ≥ 0.75` | `cos ≥ 0.5` (equivalent to the old 0.5) |

- To keep the same filtering strength as ≤ 0.4.21, set `scoreThreshold` to 0.75;
- Remote vector backends (`http`/`volcengine`/`vikingdb`) and IP/L2/sparse-fusion scores are **unaffected** — no adjustment is needed;
- If weak matches become more visible after upgrading, tune between 0.5 and 0.75 as needed.

### OpenViking server v0.5.2 / official plugin 0.5.29–0.5.44

- **Project isolation is unchanged**: the peer still comes from the git identity of the session's workspace (`shared/workspace-peer.mjs` and `workspace-identity.mjs` are identical across 0.5.20→0.5.44), and `recallPeerScope: actor` still sends `peer_scope` to `/search/search`.
- **`/mcp` rejects the root key**: deployments that use the root key as a client key still pass the data-plane probe after upgrading, but every memory tool fails; this plugin reports that condition.
- **External peer identities use lossless `ext-<base64>`**: old lossy peer directories are not read automatically; ambiguous data needs an operator to confirm ownership and migrate. This plugin therefore rejects the `ext-` prefix in its peer validation, so a manual pin cannot fall into the server's external-identity namespace.
- **Event decay protection defaults to `30d` since 0.5.41**: the official dsh default for `recallEventsDecayProtection` changed from empty (no protection) to `30d`, while the `magpie` harness keeps empty; `off` makes the official loader omit `events_time_decay_protection`, leaving the server's no-protection default. The tuning card follows the 0.5.44 default: empty restores it, `off` disables protection. Both require official plugin ≥0.5.41; 0.5.29–0.5.40 still default to empty and have no `off` sentinel, so leave the field empty there.
- **0.5.41 adds `ov-memory-doctor`**: the official package ships a diagnostic script and a matching skill that check the install, configuration and server connection. They are independent of this plugin; run `node ~/.dsh/profiles/web/node_modules/@openviking/dsh-memory-plugin/scripts/ov-memory-doctor.mjs` when needed.
- **0.5.42 adds the session-history pointer**: after a compaction finishes or a session resumes, the official plugin injects `<openviking-context source="session-history">` once and fills `session` on `session_history` calls through `tools/execute`. This plugin does not parse that text; with the session turned off, its pre-step still removes every official injection and tool calls still pass its `tools.guard()` gate first. `sessionHistoryPointer`, `sealSecrets` and `enrollToolSecrets` are session capabilities, so the seven-knob tuning card does not expose them; a value written to `plugin.dsh` manually is preserved.
- **0.5.44's new keys are not wired yet**: in the 0.5.44 npm package `sealSecrets` / `enrollToolSecrets` have schema declarations but no consumer; the `uri-guard` change that lets `viking://` sit inside `{{ov_privacy:…}}` references does not affect this plugin.
- **Official keys**: `recallEventsDecayProtection` (added in 0.5.29, exposed in the tuning card; its default changed to `30d` in 0.5.41). `captureRedact` was removed in 0.5.30 together with client-side capture redaction; 0.5.34 ignores the key. This plugin leaves a stale value in place, but it should no longer be relied on.
- **0.5.34 client-side recall compression**: `recallCompress`, `recallCompressTimeoutMs`, `recallCompressModel` and `recallCompressThinking` let the official plugin compress recall through DSH's configured model. It is `off` by default for DSH, so existing behavior is unchanged. This plugin does not expose these keys; a value written to `plugin.dsh` manually is preserved. When enabled, the compression call runs inside `recallMessage`, and this plugin's per-session switch still short-circuits before it starts.

### OpenViking server v0.5.0

- **Config-file location follows the official plugin**: the `ovcli.conf` / `ov.conf` this plugin reads and writes now resolve through the same chain as the official plugin's `shared/credentials.mjs` — `OPENVIKING_CLI_CONFIG_FILE` selects `ovcli.conf`, `OPENVIKING_CONFIG_FILE` selects `ov.conf`, each falling back to the default under `~/.openviking`, with the same backward-compat where a lone ovcli-shaped `OPENVIKING_CONFIG_FILE` stands in for `ovcli.conf`. v0.5.0 (#5551) makes `OPENVIKING_CLI_CONFIG_FILE` the canonical selector for `ov status` / `ov config`, so the config page always edits the file the running plugin actually loads instead of a different one when that variable is set.
- **`recallExcludeUris` with a directory excludes the whole subtree**: since v0.5.0 (#5627), passing a directory URI in `exclude_uris` excludes the entire subtree (older servers matched the string exactly, so a directory excluded nothing). This plugin passes the key through verbatim; the name and value domain (a list of URIs) are unchanged, so no adaptation is needed — expect every entry under a directory to be excluded when you list one.
- Working Memory defaulting off, plugin commit archiving all messages, context recall no longer returning system preset directories, and the MCP `remember` return-text change are all server- or official-plugin-internal; none touch the keys this plugin writes or the endpoints it calls, so no adaptation is needed. OpenViking Gateway is a separate component (its own process, the `gateway` section of `ov.conf`, and `/api/v1/admin/gateway/*`); this plugin neither configures nor orchestrates the gateway.

## Development

```bash
npm ci
npm run build       # Generates lib/; no .tgz is produced
npm test            # Unit tests + Playwright E2E
```

`lib/` is not committed: the release workflow generates it with `npm pack` after the gate passes, and ships the tarball both as a GitHub Release asset and to npm. `npm run build` clears `lib/` before compiling, so deleting a source file cannot leave a stale artifact behind; `lib/standalone.js` exists only for Playwright and is never published. The release process and body format live in `.github/RELEASE_TEMPLATE.md` — do not tag or publish by hand.

## Tests

```bash
npm run test:unit
npm run test:e2e
```

The Playwright suite covers `ovcli.conf` import and save, invalid endpoint protection, server-side user-key validation, temporary-root-key account/user selection, and Chinese browser-language rendering.

## Project layout

```text
src/
  ovcli-config.ts       ovcli.conf read, validation, atomic writes, permissions
  openviking-paths.ts   resolve ovcli.conf / ov.conf paths like the official plugin
  local-discovery.ts    non-sensitive ov.conf discovery
  openviking-client.ts  data-plane connection and identity validation
  openviking-admin.ts   official Admin API adapter
  manager-api.ts        DSH same-origin HTTP routes (including session toggle)
  session-toggle.ts     in-memory per-session OpenViking toggle state
  ui-preferences.ts     this plugin's own preferences (composer pill, MCP remember switch)
  ov-prestep.ts         identify and strip official-plugin pre-step injections
  ov-tool-guard.ts      deny mcp__openviking__* tools while a session is off
  openviking-gate.ts    per-session short-circuit wrapper over OpenVikingRuntime
  client/               DSH Web UI, input-bar toggle button, styles, i18n
```

## License

[MIT License](LICENSE).
