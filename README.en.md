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

The `add` commands above are for first-time installation. For an installed package, use **Update** on the DSH plugins page, or remove it before installing the target version/local tgz. Modern HMR profiles return `already-installed` for another `add` without updating anything; restarting does not turn that failure into an upgrade. Follow the returned `application` and `nextStep`: verify an `applied` update directly, and restart only when the result requires it. Open the `openviking-manager` configuration page after successful installation.

You can also install a GitHub Release asset directly — pre-releases ship only there, never to npm:

```bash
dsh plugin --profile web add https://github.com/xbzbing/dsh-openviking-manager/releases/download/<TAG>/dsh-openviking-manager-<VERSION>.tgz
```

Install only from npm or a Release asset. The repository has no `lib/` build output, so installing the Git source tree cannot load the plugin.

## Features

- Read, import, and atomically update `~/.openviking/ovcli.conf`.
- Preserve an existing `user_key`; the browser receives a masked value only.
- Check OpenViking `/health`, `/ready`, and authenticated user identity.
- Detect malformed JSON and unsafe `ovcli.conf` permissions; offer a confirmed local permission repair.
- Local discovery reads non-sensitive `~/.openviking/ov.conf` state, such as authentication mode and root-key availability. `ovcli.conf` always takes precedence.
- Temporarily use a `root_api_key` with the official Admin API to list accounts/users, create accounts/users, and rotate a user key.
- Derive the Studio URL as `<endpoint>/studio`; users can override it for a reverse proxy.
- Per-session OpenViking modes: the composer has a single "OpenViking" pill whose indicator shape carries the mode (filled circle = full, ring = read-only, short grey bar = off, dashed ring = unknown) instead of a mode label, and which opens one menu offering off, read-only, or full — no separate switch plus dropdown. It is hidden by default; show it from the "Composer pill" card. Hiding it does not disable memory. Ordinary main sessions default to full; project subagents, including continuable subagents, and confirmed automation task batches default to read-only. Both are configurable (off or full) in the Restricted sessions card, whose default stays read-only. Missing purpose metadata does not exclude an ordinary session. A parent's off policy also closes its subagents. Selecting full restores automatic admission rather than overriding a subagent/task restriction. Explicit read-only/off choices survive restart. An unavailable adapter refuses changes instead of falsely confirming off; read-only needs a verified shared-flow adapter.
- Read-only retains official profile, native recall and memory/Working Memory reads, while preventing new client capture, session creation/configuration, commits, explicit WM generation and OpenViking MCP writes. Automation is scoped to confirmed task batches, not permanently to the project; management notices are not task queries. Native reads can still perform expansion, compression, auditing and local state updates; the manager does not control the server's internal read implementation. Read-only is not zero-cost or log-free and does not revoke earlier in-flight or queued writes.
- Four MCP tool levels (**No remember by default**): the "MCP tools" card offers All / No remember / Read-only / Off. No remember removes only `mcp__openviking__remember` itself because it takes no peer argument and lands in the user-level space. Read-only removes the write tools known to this version — remember, write, edit, forget, add_resource, add_skill, set_acl, privacy_upsert, cancel_watch and invoke_mcp_tool; write tools a later server adds need a release to be covered and are not removed automatically. Off removes every OpenViking MCP tool. `invoke_mcp_tool` is a generic proxy for the upstream MCP tools configured in OpenViking, so the default level leaves it in place while Read-only treats it as a write tool. Removal is from each session's model-facing tool list, not just a call rejection. All four levels govern manual tool calls only: **long-term memory does not depend on MCP** — automatic capture, commit and recall are HTTP calls and keep writing to the session's project peer. The level applies to every session and lives in this plugin's own `preferences.json`.
- Project memory isolation (**on by default**): writes the official `plugin.dsh.recallPeerScope` key. On the first config-page load, when no layer defines it, the manager writes `actor` and requests a reload. `actor` recalls only the project's peer; the official plugin derives that peer from each session's workspace git identity (remote first, repository root otherwise). One project shares across agents, machines, clones and worktrees; different projects remain isolated. Off explicitly writes `all`, restoring the official project-first, cross-project-penalized recall policy. Only the DSH section is changed, not the shared `plugin` settings of other harnesses. Profile injection and shared resources are unaffected; workspace configuration is displayed but never written.
- A memory isolation rule: the "Memory isolation rule" card decides which directories count as one project. The default is repository first, then the directory, so clones share and directories outside git stay separate; the official `git` preset is one click away. A repository can declare `peer.source` itself, in which case the card is read-only and names the workspace layer.
- Recall tuning: adjust the official plugin's automatic recall from the same page — `scoreThreshold` (recall score threshold: this plugin defaults to 0.5, the official default is 0.35), `recallLimit` (maximum injected items, official default 10), `recallQueryExpansion` (query expansion: this plugin defaults to off, the official default is auto), `recallExcludeUris` (URI subtrees that are never recalled, handy for boilerplate directory files such as skills or resources indexes), `recallEventsDecayProtection` (how long event memories keep their score: the official dsh default is `30d`, `off` disables protection, empty restores the default), `timeoutMs` (request timeout: this plugin defaults to 15000ms, the official dsh default is 10000) and `recallContextTimeoutMs` (recall search timeout: official default 0 = derive from the request timeout and the expansion/rewrite floor). When the backend's search/rerank hangs, lowering these two timeouts lets recall fail fast instead of stalling the whole turn (session-aware search has a 15s/45s floor, so only a positive `recallContextTimeoutMs` shortens it). Key names and value domains come straight from the official config-schema; only `plugin.dsh` is written and every other key, including the shared `plugin` section used by other harnesses, is preserved (restoring a knob to stock removes the same key from the shared section so a residual value cannot keep pinning it). The threshold, the expansion and the request timeout carry a **product default**: the first config-page load writes them when the file does not define them and reloads, the same mechanism the isolation switch uses. Clearing a field returns that knob to its default, while the remaining keys are removed to restore the official default. `OPENVIKING_*` environment variables outrank the file, so an overridden field is read-only and shows a warning. Saving reloads the official memory plugin automatically, exactly like the isolation switch. While there is something unsaved, the card says the reload commits and archives every open session once; the note disappears after a successful save.
- Commit tuning: edits only official `commitTokenThreshold` (accumulated token threshold), `commitIdleSeconds` (idle commit seconds; 0 disables this trigger), and `autoCommitOnCompact` (commit on compaction). The card shows configuration resolution, official DSH defaults and actual sources; effective workspace/env overrides are read-only. Opening it does not initialize defaults or reload. Cost suggestions only fill a draft (250000 / 0 / false), require explicit save, and do not disable other commit triggers. Empty/inherit removes only the corresponding `plugin.dsh` override, preserving shared, workspace and env settings. One save/reload handles all three keys; no-op saves do neither. While there is something unsaved, the card says the reload commits and archives every open session once; the note disappears after a successful save. Stale revisions return 409, and a successful save with an incomplete reload is reported separately. A config view is not proof of the loaded runtime state.
- Project peer id (advanced, **empty by default**): writes `plugin.dsh.peerId` for directories whose identity cannot be represented by the normal project rule. The isolation switch sets the recall *range*; the peer id sets *who you are*:
  - **Empty (recommended, multi-repository setup)**: the official plugin derives a peer from each session's workspace git identity, so every repository automatically becomes its own topic with recall across sessions inside it, and no per-repository configuration is needed. **When one DSH instance works across multiple repositories, keep this empty** — the `OpenViking MCP: actor-scoped recall needs an explicit peer id ...` log line is expected then and can be ignored: it only affects the manual MCP tools (which fall back to broad cross-peer recall), not the automatically injected, isolated memories.
  - **Set**: every project in this process shares that peer, overriding automatic derivation and defeating per-project isolation. Keep it empty for ordinary multi-repository work. "Fill from current repository" uses official resolution, including workspace `peer.id` / `peer.source`. The `ext-` prefix is rejected because the server reserves it for lossless external identities. Clearing removes `plugin.dsh.peerId` and residual shared pins to restore automatic derivation. `OPENVIKING_PEER_ID` and top-level `actor_peer_id`/`peer_id` credentials outrank it and are shown read-only; the manager never edits those top-level credentials. Saving requests an official-plugin reload.
- Follow the DSH system language setting with Simplified Chinese and English UI dictionaries.

## Screenshots

| In DSH | Recovery and initialization |
| :---: | :---: |
| ![openviking-manager in the DSH plugins page](docs/assets/screenshots/en/01-plugin-list.png) | ![Recover or initialize access: list accounts](docs/assets/screenshots/en/03-recovery-accounts.png) |
| ![Plugin page: connection configuration and verification](docs/assets/screenshots/en/02-configuration.png) | ![Recover or initialize access: create user](docs/assets/screenshots/en/04-create-user.png) |

These screenshots and the banner are historical illustrations, not a complete view of this version's modes/commit card. Follow the current descriptions and UI. `npm run screenshots` captures an isolated instance, not acceptance of the running profile; the Simplified Chinese set lives in [README.md](README.md).

## Security boundaries

- `root_api_key` is used only for the current browser form and a same-origin management request. It is never written to `ovcli.conf`; the form is cleared after creation or key rotation succeeds.
- An existing `user_key` is read locally by the server and never returned to the browser in plaintext. Connection verification works without exposing that key.
- Management routes accept only a Host this server actually answers for (loopback plus the bound origin), require a matching Origin when one is sent, use `no-store` responses, and do not log authorization headers. A reverse-proxy deployment can add its public host through `DSH_OPENVIKING_MANAGER_ALLOWED_HOSTS`. Changing the endpoint origin clears the stored user key instead of forwarding it to the new server.
- Explicit read-only/off choices live in manager-owned preferences and survive restart. Full clears the override and reapplies the official identity/current task policy. Automatic admission and active-step snapshots are derived in memory; session restoration reads only its own events, never an ancestor's fork seed as its identity. Damaged preferences fail closed for new writes and refuse mode changes rather than silently defaulting to full.
- The composer pill visibility, the four MCP tool levels and the two restricted-session defaults are this plugin's own preferences, stored in `$DSH_HOME/plugin-data/dsh-openviking-manager/preferences.json` (default `~/.dsh`), never in `ovcli.conf`. The MCP level applies to the current sessions' tool lists immediately after saving (new sessions apply it at creation) and is reloaded from that file on restart.
- Turning a session off only affects subsequent agent steps: context already injected into history remains. It does not revoke admitted work, the shared offline queue or server auto-commit, so another enabled session may still replay earlier writes. With debug enabled the official plugin may still log a skip. This plugin does not start, stop, or reconfigure the OpenViking server, and does not replace the official memory plugin.
- The isolation switch writes only officially declared `plugin.dsh.recallPeerScope`, explicitly `actor` or `all`, preserving unknown keys and the shared `plugin` section. Reloads use public Cordis mechanisms, never edits to official code. Side effects may include a final commit/archive and a brief MCP tool rebuild. `OPENVIKING_RECALL_PEER_SCOPE` and workspace layers outrank the file and their source is displayed. Saving configuration and confirming a reload are separate outcomes.
- Recall tuning writes only the officially declared `scoreThreshold`, `recallLimit`, `recallQueryExpansion`, `recallExcludeUris`, `recallEventsDecayProtection`, `timeoutMs` and `recallContextTimeoutMs` keys. Keys come from the official config-schema; `recallEventsDecayProtection` is additionally checked against the server's duration syntax and the official loader's `off` sentinel, so an out-of-range or malformed request is rejected without touching the file, and every other key in `ovcli.conf` (credentials included) is preserved. The product defaults (`scoreThreshold` 0.5, `recallQueryExpansion` off, `timeoutMs` 15000) only write an official key on the first config-page load — they never redefine the official default, so a file or environment value still wins and a keyless file behaves officially until it is initialised. `OPENVIKING_SCORE_THRESHOLD`, `OPENVIKING_RECALL_LIMIT`, `OPENVIKING_RECALL_QUERY_EXPANSION`, `OPENVIKING_RECALL_EXCLUDE_URIS`, `OPENVIKING_RECALL_EVENTS_DECAY_PROTECTION`, `OPENVIKING_TIMEOUT_MS` and `OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS` outrank the file, so an overridden field is read-only and shows a warning.
- Project peer id writes only `plugin.dsh.peerId`, preserving unknown keys and top-level credentials. Validation rejects invalid length/characters and the server-reserved `ext-` prefix. Clearing deletes the DSH override and residual shared peer pins to restore official per-session derivation; it never edits top-level `actor_peer_id`/`peer_id`. `OPENVIKING_PEER_ID` and higher credential/workspace layers are displayed with their actual source. "Fill from current repository" uses the official workspace-peer resolver. Keep this field empty for multi-repository isolation; the MCP log about a missing explicit peer id affects manual tools, not automatic project-scoped recall.
- Commit tuning uses same-origin, `no-store` GET/PUT `/commit-tuning`. PUT requires the read revision and all three values (number/boolean/null), merging only the three official DSH keys. GET is a configuration plan, not proof of the loaded state. The manager's mutation queue prevents its own cards overwriting each other, not cross-process writes. Valid `OPENVIKING_COMMIT_TOKEN_THRESHOLD`, `OPENVIKING_COMMIT_IDLE_SECONDS` and `OPENVIKING_AUTO_COMMIT_ON_COMPACT` overrides are displayed read-only, never copied into the file.
- All cards follow the official raw-merge-before-coercion semantics and report actual host input, legacy `ov.conf.dsh`, shared, DSH, workspace and environment sources. Raw workspace diagnostics are separate from normalized values. Valid numeric/boolean string overrides survive unrelated edits; an unparseable existing commit override makes that card non-writable. Initial loading state is unknown, not active. Reload acknowledges only its pre-dispatch plan; intervening changes stay pending. A saved file whose view is temporarily unreadable is reported separately without replaying PUT. Explicit host/legacy/env peer-source rules are not overwritten by initialization suggestions.
- React18 baseline and React19 types/isolated-browser checks use the actual production loader, one host React seed and StrictMode slot registration, without shipping a second React copy. This does not establish real-profile installation. Tests use temporary OpenViking state paths; review found that some earlier tests may have touched real identity-cache metadata. Isolation is now fixed, and the pre-existing real cache was neither read nor cleaned up.

### Dependency audit notes

The vulnerable MCP SDK/client and core in this test root are now 2.3.0. Full/production root audits and the separate React19 test graph report zero findings. A narrow version override avoids downgrading the official plugin or bulk-upgrading host packages. Real HTTP MCP regressions cover the [OAuth credential-origin advisory](https://github.com/advisories/GHSA-6qxp-vccf-f47h) and [cross-origin redirect advisory](https://github.com/advisories/GHSA-6prh-2h8m-c8cw), pagination, cancellation, disposal and credential-free cross-origin 307/308 handling. Root overrides do not patch a consumer profile: check its official/host MCP SDK and migrate or clear old issuer-less OAuth credentials before installation. A clean repository audit is not evidence that the running profile has been upgraded.

## Requirements

- Node.js `>= 22`
- DSH `>= 0.1.6-alpha.2 < 0.3.0-0`
- A reachable OpenViking service
- Official `@openviking/dsh-memory-plugin`: shared-flow candidates are selected by architecture contract, not a patch-version list. Isolated baselines cover real `1.0.0`, SHA-512-verified `1.0.1`, and legacy runtime `0.5.44`. The official plugin's own DSH requirements still apply (`1.0.0` requires DSH `>= 0.1.7-rc.2 < 1.0.0-0`).

## Session adaptation and compatibility boundaries

| Official architecture | Adapter | Capability boundary |
| --- | --- | --- |
| shared-flow (real 1.0.0 / 1.0.1 verified) | Nonexecuting AST contract + instance identity + wrapper health | Verified paths support full / read-only / off; no blanket promise for future versions |
| Legacy runtime 0.5.29–0.5.44 | Complete runtime interface gate | Full works, off closes; unavailable read-only blocks runtime work without claiming retained reads |
| Other architectures or mismatched artifacts | Refuse admission | Unavailable status; PUT 409 without storing a mode |

- Shared-flow verification checks critical bindings, synchronous read/skip control flow, context refresh consumption and official read helpers. Acorn parses, never executes candidate source. This is an approved internal seam, not a public API. Contract, Cordis callback or wrapper identity mismatches refuse changes; returning focus rechecks status.
- Legacy startup/reads mix in session creation and pending replay, so they cannot safely provide the new native read-only path. Persistent off, parent off and read-only/damaged-preference fallback consume the same admission rules. Non-full blocks legacy runtime work and read-only is reported unavailable. Use verified shared-flow to retain native subagent/task reads.
- Startup/end use live admission; prompts, capture and compaction use the active step snapshot, falling back to live policy outside a step. Switching mid-step neither changes admitted work nor revokes old queues. Read-only MCP uses tool and argument allowlists: full reads that can execute Live Context need explicit pagination instead.
- Read-only binds the actual official fiber configuration and invokes the same instance's pure profile/native recall paths, preserving real agent-message/schedule sources. It fabricates no human messages and never replays the shared pending queue. Empty post-compaction batches also restore profile; ordinary later inputs do not repeat pure profile reads. Cancellation, cwd changes and reload discard late results. Native reads can still update debug/hook-state; the manager changes neither installed official bytes nor private caches.
- Admission conservatively checks the audited critical function grammar, bindings and control flow; it is not a general JavaScript effects interpreter. Local shadowing in unrelated unexecuted helpers no longer causes refusal. Candidates outside the legacy range try the shared-flow contract instead of being rejected by version prefix. Unknown critical execution paths remain unavailable; future-version compatibility is not guaranteed. Official `1.0.0`'s separate missing end-callback registration after reloading existing agents is not fixed here.
- Isolated tests use real official flow/entry and temporary HTTP/HOME/state directories; both 1.0.1 and legacy tarballs are SHA-512 verified, with no install scripts or access to the user's service. `npm run check` is the full gate. Passing it does not mean the real profile or running page at 3081 has been upgraded or accepted. See [ADR-0001](docs/decisions/0001-openviking-memory-cost-controls.md) for the rationale.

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
  session-admission*.ts mode admission, formal identity, task/step snapshots
  session-mode-preferences.ts persisted explicit read-only/off choices
  commit-tuning*.ts     official commit knobs, sources, persistence and API
  config-mutation.ts   manager mutation queue and revision snapshots
  ui-preferences.ts     this plugin's own preferences (composer pill, MCP tool levels, restricted-session defaults)
  ov-prestep.ts         identify and strip official-plugin pre-step injections
  ov-tool-guard.ts      deny mcp__openviking__* tools while a session is off
  openviking-gate.ts    contract adapter, module identity and wrapper health
  openviking-flow-gate.ts shared-flow read/write gate and profile revisions
  openviking-*-contract.ts nonexecuting AST consumer verification
  openviking-native-read.ts official read-only path and config lifecycle
  client/               DSH Web UI, input-bar toggle button, styles, i18n
```

## License

Independently authored code uses the [MIT License](LICENSE). Source-derived OpenViking grammar patterns retain Apache-2.0 licensing; see [third-party notices](THIRD_PARTY_NOTICES.md).
