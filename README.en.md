# dsh-openviking-manager

English | [简体中文](README.md)

![OpenViking manager](docs/assets/banner-en.png)

`dsh-openviking-manager` is a DSH Web UI plugin that manages the client connection, user keys and memory settings of an existing OpenViking service, and adds a per-session read/write, read-only or off switch. Memory sync, commit and recall stay with the official [`@openviking/dsh-memory-plugin`](https://www.npmjs.com/package/@openviking/dsh-memory-plugin); this plugin writes only officially declared keys and its own preferences file.

OpenViking is Volcano Engine's open-source context database for AI agents. See the official integration guide: [DeepSeek Harness memory plugin](https://docs.openviking.ai/en/agent-integrations/17-dsh).

## Installation

```bash
# Official memory plugin
dsh plugin --profile web add @openviking/dsh-memory-plugin@latest
# This manager
dsh plugin --profile web add dsh-openviking-manager@latest
```

`add` is for a first install only. For an installed package use "Update" on the DSH plugins page, or remove it first and add the target version; adding an already-installed package returns `already-installed`, does not update, and restarting does not turn that into an upgrade. Whether it took effect follows the returned `application` and `nextStep`: `applied` can be verified directly, and only an explicit nextStep asks for a restart.

A GitHub Release asset also works (pre-releases ship there only, never npm):

```bash
dsh plugin --profile web add https://github.com/xbzbing/dsh-openviking-manager/releases/download/<TAG>/dsh-openviking-manager-<VERSION>.tgz
```

Only npm packages and Release assets are supported; the repository has no `lib/`, so installing the Git source tree cannot load the plugin.

## Defaults that differ from the official plugin

On the **first config-page load** this plugin writes one officially declared key into `plugin.dsh`, or applies your choice when you save; it never redefines the official config-schema default. A key already defined by any layer (environment, workspace, shared section) is not overridden and its source is shown.

| Setting | Official default | This plugin | Why |
| --- | --- | --- | --- |
| `scoreThreshold` | 0.35 | **0.5** | Filters weakly related memory out of the prompt |
| `recallQueryExpansion` | `auto` | **`off`** | Stops the server widening one question into several searches, which keeps recall cost down |
| `timeoutMs` | 10000 ms | **15000 ms** | One slow backend response should not fail the whole turn |
| `recallPeerScope` | `all` (project first, cross-project penalized) | **`actor`** (project only) | Isolates projects by default |
| MCP tools | all available, `remember` included | **`remember` removed** | It takes no peer argument and writes into the user-level space |
| Subagent / automation admission | same as the main session (read/write) | **read-only** | Background batches amplify write and commit cost |

The remaining differences touch only this plugin's preferences file, never `ovcli.conf`: the composer pill is hidden by default, and an existing but unparseable `preferences.json` is refused instead of overwritten.

Clearing any of the first three restores the official default; `recallPeerScope` and the peer id are covered below.

## Features

- **Connection**: read, import and atomically update `ovcli.conf`, verify `/health`, `/ready` and the user identity. An existing `user_key` is shown masked and never returned in plaintext.
- **Diagnostics**: check JSON shape and file permissions with a confirmed one-click repair, and read non-sensitive `ov.conf` state such as the authentication mode. `ovcli.conf` always wins.
- **Account recovery**: temporarily use `root_api_key` with the official Admin API to list accounts/users, create an account or user, and rotate a user key. The key is cleared afterwards and never written to a file.
- **Session memory mode**: one "OpenViking" pill at the composer whose shape carries the mode (filled circle = read/write, ring = read-only, short grey bar = off, dashed ring = unknown) and opens a three-way menu. Main sessions default to read/write; project subagents and confirmed automation batches default to read-only and can be set to off or read/write in "Restricted sessions". An off parent also closes its subagents. Explicit read-only/off choices survive restart, and selecting read/write restores automatic policy.
- **Read-only boundary**: read-only keeps the official profile, native recall and existing memory/Working Memory reads, and blocks new client capture, commits, session-creation config and MCP writes. It is not zero-cost or log-free and does not revoke in-flight or queued writes.
- **Four MCP tool levels**: All / No remember (the default) / Read-only / Off, applied to each session's model-facing tool list rather than by rejecting calls afterwards. Read-only removes the write tools known to this version (remember, write, edit, forget, add_resource, add_skill, set_acl, privacy_upsert, cancel_watch, invoke_mcp_tool); write tools a later server adds need a release to be covered. All four levels govern manual tool calls only — **long-term memory does not depend on MCP**, because capture, commit and recall are HTTP calls.
- **Project memory isolation**: the switch writes `plugin.dsh.recallPeerScope`. On, it recalls only this project; off writes `all` and restores the official project-first, cross-project-penalized recall. The official plugin derives the peer from each session's workspace git identity (remote first, repository root otherwise), so one project shares across agents, machines, clones and worktrees while different projects stay isolated.
- **Isolation rule**: the "Memory isolation rule" card decides which directories count as one project. The default is repository first, then the directory, and the official `git` preset is one click away. A repository declaring `peer.source` makes the card read-only with its source shown.
- **Workspace status**: read-only list of each workspace's resolved peer, the directories sharing its namespace, and the keys declared in `.openviking/config.json`, `config.local.json` and `~/.openviking/workspaces/<slot>.json` (which outrank `ovcli.conf`). Entries that widen isolation, such as `recall.peer_scope: all` or a pinned `peer.id`, are flagged. This plugin never writes these files.
- **Recall tuning**: adjust the official recall keys. Fields overridden by env or workspace are read-only with a warning; saving reloads the official plugin, and while something is unsaved the card says the reload commits and archives every open session once.
- **Commit tuning**: edit only the official `commitTokenThreshold`, `commitIdleSeconds` and `autoCommitOnCompact`. The card shows the resolved values, official defaults and real sources. Suggestions are drafts only, saved when you save explicitly; clearing a field removes just that override and keeps the shared section, workspace and environment settings.
- **Project peer id (advanced)**: writes `plugin.dsh.peerId` for directories whose identity cannot be derived. **Empty by default**, which keeps per-repository derivation; setting it makes every project in this process share one peer and breaks isolation. The `ext-` prefix is rejected.
- **UI language**: follows the DSH system locale, with Simplified Chinese and English dictionaries.

## Screenshots

| In DSH | Recovery and initialization |
| :---: | :---: |
| ![openviking-manager in the DSH plugins page](docs/assets/screenshots/en/01-plugin-list.png) | ![Recover or initialize access: list accounts](docs/assets/screenshots/en/03-recovery-accounts.png) |
| ![Plugin page: connection configuration and verification](docs/assets/screenshots/en/02-configuration.png) | ![Recover or initialize access: create user](docs/assets/screenshots/en/04-create-user.png) |

These screenshots and the banner are historical illustrations, not a complete view of this version's cards and modes; follow the text and the live UI. The Simplified Chinese set lives in [README.md](README.md).

## Session adaptation and compatibility

| Official architecture | Adapter | Capability |
| --- | --- | --- |
| shared-flow (real 1.0.0 / 1.0.1 / 1.0.2 verified) | Nonexecuting AST contract + instance identity + wrapper health | Verified builds support full / read-only / off |
| Legacy runtime 0.5.29–0.5.44 | Complete runtime interface gate | Full works, off closes; read-only unavailable, no retained reads claimed |
| Other architectures or mismatched artifacts | Refuse admission | Unavailable status, PUT 409 without storing a mode |

The session gate is an approved internal seam, not a public API. A contract, Cordis callback identity or wrapper-health mismatch refuses changes, and returning focus rechecks. Legacy startup and reads mix in session creation and pending replay, so they cannot provide a safe read-only path — use a verified shared-flow adapter when you need read-only.

Startup and end use live admission; prompts, capture and compaction use the active step snapshot, so switching mid-step neither changes admitted work nor revokes old queues. Read-only binds the actual official fiber configuration and calls the same instance's pure profile/native recall, preserving real message sources and never replaying the shared queue; native reads may still update debug/hook-state. The contract conservatively checks critical grammar and control flow, is not a general JavaScript interpreter, and promises no future-version compatibility.

Isolated tests use the real official flow/entry and temporary state directories, with SHA-512 verified 1.0.0 / 1.0.1 / 1.0.2 and legacy tarballs; a green run does not mean the current profile has been upgraded. See [ADR-0001](docs/decisions/0001-openviking-memory-cost-controls.md) for the rationale.

## Security boundaries

- `root_api_key` is used only for the current browser form and one same-origin request and is never written to `ovcli.conf`. An existing `user_key` is read server-side and only its mask reaches the browser.
- Management routes accept only a Host this server actually answers for (loopback plus the bound origin), require a matching Origin when one is sent, answer `no-store` and do not log request headers. A reverse proxy can add its host through `DSH_OPENVIKING_MANAGER_ALLOWED_HOSTS`. Changing the endpoint origin clears the stored user key rather than forwarding it.
- Every configuration write is same-origin, serialized and revision-checked, and merges only officially declared keys; workspace configuration is displayed read-only and the official merge rules are never rewritten. The manager's write queue prevents its own cards from overwriting each other, not cross-process writes.
- Preferences live in `$DSH_HOME/plugin-data/dsh-openviking-manager/preferences.json`, never in `ovcli.conf`. A file that exists but cannot be parsed fails closed and refuses mode changes instead of silently restoring writable sessions.
- Turning a session off affects later steps only: context already injected into history remains, and admitted work, the shared offline queue and server auto-commit are not revoked. This plugin does not start, stop or modify the OpenViking server, and does not replace the official memory plugin.
- React18/React19 checks use the actual production loader and a single host React, without shipping a second copy; passing them does not establish real-profile installation.

## Requirements

- Node.js `>= 22`
- DSH `>= 0.1.6-alpha.2 < 0.3.0-0`
- A reachable OpenViking service
- Official `@openviking/dsh-memory-plugin`: shared-flow candidates are selected by architecture contract, not a patch-version list; isolated baselines cover SHA-512-verified `1.0.0`, `1.0.1`, `1.0.2` and legacy runtime `0.5.44`. The official plugin's own DSH requirements still apply.

## Development

```bash
npm ci
npm run build       # produces lib/, never a .tgz
npm test            # unit tests + Playwright E2E
```

`lib/` is not committed: the release workflow runs `npm pack` after the gate and publishes the asset to npm. `npm run build` wipes `lib/` before compiling, so no stale output survives; `lib/standalone.js` is only for Playwright and is not published. For the release flow and body format see `.github/RELEASE_TEMPLATE.md`; never tag or publish by hand.

## Testing

```bash
npm run test:unit
npm run test:e2e
```

E2E covers real config-file reads and writes, invalid-endpoint protection, user-key verification, the temporary root-key account/user flow, and the session-mode and tuning cards including concurrency. `npm run check` is the gate equivalent to CI.

## Project layout

```text
src/
  ovcli-config.ts       ovcli.conf read, validate, atomic write, permission repair
  openviking-paths.ts   follow the official plugin's ovcli.conf / ov.conf resolution
  local-discovery.ts    non-sensitive ov.conf discovery
  openviking-client.ts  data-plane reachability and identity
  openviking-admin.ts   official Admin API adapter
  manager-api.ts        same-origin routes (preferences, session modes, tuning, diagnostics)
  session-admission*.ts mode admission, formal identity, task-batch snapshots
  session-mode-preferences.ts explicit read-only/off persistence
  preferences-file.ts   atomic preferences IO, permissions, corruption detection
  commit-tuning*.ts     official commit keys, sources, save and routes
  recall-tuning.ts      official recall keys, product defaults and sources
  mcp-tool-policy.ts    deny sets for the four MCP levels
  mcp-tool-restriction.ts install/lift per-session tool restrictions
  ov-tool-guard.ts      call-time guard and session-off denial
  openviking-gate.ts    bounded official adapter, module identity and wrapper health
  openviking-flow-gate.ts shared-flow read/write gate and context refresh
  openviking-*-contract.ts nonexecuting AST consumption contracts
  openviking-native-read.ts official read-only reads and config lifecycle
  client/               DSH pages, pill, tuning cards, styles and i18n
```

## License

Original code in this project is [MIT licensed](LICENSE). OpenViking-derived syntax is kept under Apache-2.0; see [third-party notices](THIRD_PARTY_NOTICES.md).
