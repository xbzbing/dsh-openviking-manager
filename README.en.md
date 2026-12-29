# dsh-openviking-manager

English | [简体中文](README.md)

![OpenViking manager](docs/assets/banner-en.png)

`dsh-openviking-manager` is a DSH Web UI plugin that manages the client connection, user keys and memory settings of an existing OpenViking service, and adds a per-session read/write, read-only or off switch (read-only requires the official 1.0.8+ policy service). Memory sync, commit and recall stay with the official [`@openviking/dsh-memory-plugin`](https://www.npmjs.com/package/@openviking/dsh-memory-plugin); this plugin writes only officially declared keys and its own preferences file.

OpenViking is Volcano Engine's open-source context database for AI agents. See the official integration guide: [DeepSeek Harness memory plugin](https://docs.openviking.ai/en/agent-integrations/17-dsh). To deploy an OpenViking service locally, see [DEPLOYMENT.md](DEPLOYMENT.md) (in Chinese), which walks through a Docker Compose deployment with a local embedding model, using v0.5.10 as the example.

## Version compatibility

We are very glad to see that, starting with 1.0.8, the official plugin formally supports `normal` (read/write), `read-only` and `off` through its `openvikingMemory` session policy service; the capabilities preset by this plugin now count as "officially recognized". When that service is available, this plugin's session switch also offers these three modes; on 1.0.0–1.0.7 or when the service is absent, it still offers only read/write and off. The supported official plugin range is `>=1.0.0`; 0.5.x is no longer supported.

The official session policy restricts the relevant OpenViking MCP tools in read-only and off modes, but MCP still has no peer-level concept: `remember` has no project attribution and writes to the user-level space ([#3326](https://github.com/volcengine/OpenViking/issues/3326#issuecomment-5055973994), [#6917](https://github.com/volcengine/OpenViking/issues/6917#issuecomment-6625110128); the related PR [#6999](https://github.com/volcengine/OpenViking/pull/6999) was closed without merging). To keep an agent's manual `remember` calls from writing project memories to the user-level space and mixing memories across projects, this plugin still removes that tool by default.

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

The remaining differences touch only this plugin's preferences file, never `ovcli.conf`: the composer pill is hidden by default, and an existing but unparseable `preferences.json` is refused instead of overwritten.

Clearing any of the first three restores the official default; `recallPeerScope` and the peer id are covered below.

## Features

- **Connection**: read, import and atomically update `ovcli.conf`, verify `/health`, `/ready` and the user identity. An existing `user_key` is shown masked and never returned in plaintext.
- **Diagnostics**: check JSON shape and file permissions with a confirmed one-click repair, and read non-sensitive `ov.conf` state such as the authentication mode. `ovcli.conf` always wins.
- **Account recovery**: temporarily use `root_api_key` with the official Admin API to list accounts/users, create an account or user, and rotate a user key. The key is cleared afterwards and never written to a file.
- **Session memory mode**: one "OpenViking" pill at the composer whose shape carries the mode (filled circle = read/write, hollow circle = read-only, short grey bar = off, dashed ring = unknown). The menu follows capability: with the official 1.0.8+ `openvikingMemory` policy service it offers read/write, read-only and off; on 1.0.0–1.0.7 or without that service it keeps the two choices read/write and off. Ordinary sessions, project subagents and confirmed automation batches default to read/write; the "Restricted sessions" card can always make subagents or automation off, and can make them read-only only with the official policy service. While the service is present a parent's off or read-only choice follows every `parentSession`, forks included; older releases inherit only a parent off. Explicit off and read-only choices persist, while selecting read/write clears the override and restores automatic policy; an explicit read-only choice cannot override a parent or restricted-default off (the strictest mode wins). On a downgrade or when the policy service is absent, a stored read-only choice takes effect as fail-closed `off` without rewriting the file, and becomes read-only again when the service returns. The API keeps the persisted choice separate from its effective permission; explicitly selecting the displayed off writes a real `off` instead of being treated as a no-op. The manager's event gate enforces read-only write stages independently of the official effective policy, so a wider shared override from another policy consumer cannot reopen writes or `invoke_mcp_tool`.
- **Off boundary**: off makes the official flow stop reading or writing memory for that session's startup, prompt, capture and compaction stages: on 1.0.8+, when the live and active-step decisions are both off, the official `openvikingMemory` policy service short-circuits it natively as `off` (and also blocks OpenViking tools, skills and URI notices); when they disagree, or on releases without that service, the manager's event-aware gate (`read.skip`) handles the event. In-flight or queued requests are not revoked. MCP tools keep their own four levels and do not follow the session switch automatically.
- **Read-only boundary**: with the official 1.0.8+ policy service, read-only keeps profiles, automatic recall and read-only MCP tools while blocking new capture, compaction, session-end commits and OpenViking MCP write tools (`invoke_mcp_tool` is also disabled because its read/write effect cannot be classified statically); `search` is the exception and stays allowed. It is not zero-cost or free of local side effects: recall and reads may still call the service and update local hook-state, and in-flight or queued requests are not revoked. When the live and step snapshots disagree, the manager keeps blocking write stages and write tools according to the step snapshot.
- **Four MCP tool levels**: All / No remember (the default) / Read-only / Off, applied to each session's model-facing tool list rather than by rejecting calls afterwards. Read-only removes the write tools known to this version (remember, write, edit, forget, add_resource, add_skill, set_acl, privacy_upsert, cancel_watch, invoke_mcp_tool); write tools a later server adds need a release to be covered. All four levels govern manual tool calls only — **long-term memory does not depend on MCP**, because capture, commit and recall are HTTP calls.
- **Project memory isolation**: the switch writes `plugin.dsh.recallPeerScope`. On, it recalls only this project; off writes `all` and restores the official project-first, cross-project-penalized recall. The official plugin derives the peer from each session's workspace git identity (remote first, repository root otherwise), so one project shares across agents, machines, clones and worktrees while different projects stay isolated.
- **Isolation rule**: the "Memory isolation rule" card decides which directories count as one project. The default is repository first, then the directory, and the official `git` preset is one click away. A repository declaring `peer.source` makes the card read-only with its source shown.
- **Workspace status**: read-only list of each workspace's resolved peer, the directories sharing its namespace, and the keys declared in `.openviking/config.json`, `config.local.json` and `~/.openviking/workspaces/<slot>.json` (which outrank `ovcli.conf`). Entries that widen isolation, such as `recall.peer_scope: all` or a pinned `peer.id`, are flagged. This plugin never writes these files.
- **Recall tuning**: adjust the official recall keys. Fields overridden by env or workspace are read-only with a warning; saving reloads the official plugin, and while something is unsaved the card says the reload commits and archives every open session once.
- **Commit tuning**: edit only the official `commitTokenThreshold`, `commitIdleSeconds` and `autoCommitOnCompact`. The card shows the resolved values, official defaults and real sources. Suggestions are drafts only, saved when you save explicitly; clearing a field removes just that override and keeps the shared section, workspace and environment settings.
- **Call statistics**: see [activity on this DSH instance](#call-statistics-for-this-instance), with totals for today or the last seven days and a breakdown by session. Refreshing the report does not contact OpenViking.
- **Project peer id (advanced)**: writes `plugin.dsh.peerId` for directories whose identity cannot be derived. **Empty by default**, which keeps per-repository derivation; setting it makes every project in this process share one peer and breaks isolation. The `ext-` prefix is rejected.
- **UI language**: follows the DSH system locale, with Simplified Chinese and English dictionaries.

## Call statistics for this instance

The report shows what the plugins did on this DSH instance, not everything in the OpenViking account. Opening, refreshing and paging use only local records. Titles come from the local DSH session list; a missing title is shown as “Untitled session.” For example, if A and B share an OpenViking account and only B sends a message, neither A’s message count nor its session list changes. Recorded activity remains available when OpenViking is offline.

| Metric | What it counts |
| --- | --- |
| Capture | Messages sent and messages queued are counted separately, in **messages**. Queued does not mean delivered and is not the current queue length. |
| Recall | Fresh hits, cache reuse, misses and errors are distinct. Reuse is not a new query, and a hit does not mean the model ultimately received the content. |
| Commit | Only commits the official plugin reports as successful at compaction or session end. Server-side commits triggered by token or idle thresholds and manual commits by other clients are not counted. |
| Skips and blocked tools | Flow skips record the observed stage and reason, not an error. A tool call actually denied by the manager is counted separately. Hiding a tool without a call is not a denial; policy decisions made before observation are not inferred. |
| Management operations | A session mode change belongs to its session. Configuration saves and official plugin reloads belong to the instance and do not add an active session. Save and reload outcomes are recorded separately; reading the report does not count. |

Time ranges use local calendar days. With complete observation, `0` means no such action was recorded. Unsupported or unobservable metrics show `—`; an incomplete count with recorded activity shows a lower bound (`≥`). Server history is never used to fill gaps. The report retains seven days, with details for up to 200 sessions per day; additional activity still counts toward action totals. The recent activity list holds up to 100 entries, not a full log; entries in the same minute with the same action, stage, reason and session are shown as one row with a summed count. No message or recall text, titles, keys or raw errors are stored.

By default, counters live in memory and start fresh when the manager reloads or DSH restarts. To keep history, set `OVM_STATS_SLOT` (for example, `web-a`) **in the environment that launches this DSH instance** and reuse that name and `DSH_HOME` after restart. Names are 1–64 ASCII letters, digits, hyphens or underscores and must start with a letter or digit. Give each instance sharing a `DSH_HOME` a different slot; an occupied slot is neither read nor overwritten by a second instance. The previous `work-proof.json` is left untouched and is not imported because its records cannot be reliably attributed to an instance.

## Screenshots

| In DSH | Recovery and initialization |
| :---: | :---: |
| ![openviking-manager in the DSH plugins page](docs/assets/screenshots/en/01-plugin-list.png) | ![Recover or initialize access: list accounts](docs/assets/screenshots/en/03-recovery-accounts.png) |
| ![Plugin page: connection configuration and verification](docs/assets/screenshots/en/02-configuration.png) | ![Recover or initialize access: create user](docs/assets/screenshots/en/04-create-user.png) |

These screenshots and the banner are historical illustrations, not a complete view of this version's cards and modes; follow the text and the live UI. The Simplified Chinese set lives in [README.md](README.md).

## Session adaptation and compatibility

| Official architecture | Adapter | Capability |
| --- | --- | --- |
| shared-flow 1.0.8+ (real 1.0.8 / 1.0.12 verified) | Official `openvikingMemory` session policy service + the existing contract as fallback | full / read-only / off; the official native `read-only` keeps reads and blocks write stages and write tools, while native `off` also blocks tools, skills and URI notices |
| shared-flow 1.0.0–1.0.7 and later versions verified by the same contract (real 1.0.0 / 1.0.1 / 1.0.2 verified) | Minimal nonexecuting contract + instance identity | Verified builds support full / off; read-only is not exposed |
| Other architectures or mismatched artifacts | Refuse admission | Unavailable status, PUT 409 without storing a mode |

Manager 1.0.0 no longer supports official plugin 0.5.x, including the legacy runtime gate for 0.5.29–0.5.44. Users still on 0.5.x should keep manager 0.9.1 or upgrade the official plugin to 1.x first.

Since 1.0.8 the official plugin provides the public `openvikingMemory` session policy service. The manager accepts it only when the live fiber that provides it belongs to the audited official adapter, injects it optionally, and registers a resolver for the persisted choice (full / read-only / off map to `normal` / `read-only` / `off`). At step snapshots, preference saves and service replacement it notifies the official store by re-registering that same resolver (which re-runs its listeners without writing the shared override table). The official policy is session-scoped and runs before the flow, so the manager reports `off` only when both the live decision (start/end) and the active-step decision (prompt/capture/compact) are off, and reports `read-only` only when both are read-only; while they disagree the official policy stays `normal` and the event-aware contract gate plus the manager's tool guard enforce the step snapshot's write stages and write tools, preserving the live/snapshot semantics. While the service is present, the manager's admission also inherits the strictest parent policy (off > read-only > normal, forks included) along every `parentSession`, matching the official rule; older releases and the service's absence keep the subagent-only lineage rule and advertise only two modes (a stored restricted read-only choice remains in the file but takes effect as fail-closed `off`), with the contract gate remaining as the fallback. A persisted read-only choice on an older release or without the service takes effect as fail-closed `off`: it never grants writes and the file is not rewritten.

For releases without the service (1.0.0–1.0.7, and later releases without that service that pass the same contract), the session gate is still an approved internal seam, not a public API. The contract checks exactly three things: the official entry `index.mjs` still dispatches events through `runStage` without reaching around the skip join, `host.mjs` default-exports an object with a `read` function, and `shared/flow/index.mjs` calls `host.read(...)` with a `read.skip` that blocks later stages; it reads no version number and keeps no version allowlist. A contract or Cordis callback-identity mismatch reports the session gate unavailable and answers PUT with 409, while the configuration page and the four MCP levels keep working; returning focus rechecks.

Startup and end use live admission; prompts, capture and compaction use the active step snapshot, so switching mid-step neither changes admitted work nor revokes old queues. The official flow owns profile construction, hook-state and failed-profile retries; this plugin wraps `read` only on contract-verified releases without the policy service.

Isolated tests use the real official flow/entry and temporary state directories, with SHA-512 verified 1.0.0 / 1.0.1 / 1.0.2 / 1.0.8 / 1.0.12; a green run does not mean the current profile has been upgraded. See [ADR-0001](docs/decisions/0001-openviking-memory-cost-controls.md) for the rationale.

## Security boundaries

- `root_api_key` is used only for the current browser form and one same-origin request and is never written to `ovcli.conf`. An existing `user_key` is read server-side and only its mask reaches the browser.
- Management routes accept only a Host this server actually answers for (loopback plus the bound origin), require a matching Origin when one is sent, answer `no-store` and do not log request headers. A reverse proxy can add its host through `DSH_OPENVIKING_MANAGER_ALLOWED_HOSTS`. Changing the endpoint origin clears the stored user key rather than forwarding it.
- Every configuration write is same-origin, serialized and revision-checked, and merges only officially declared keys; workspace configuration is displayed read-only and the official merge rules are never rewritten. The manager's write queue prevents its own cards from overwriting each other, not cross-process writes.
- Preferences live in `$DSH_HOME/plugin-data/dsh-openviking-manager/preferences.json`, never in `ovcli.conf`. A file that exists but cannot be parsed fails closed and refuses mode changes instead of silently restoring writable sessions.
- Turning a session off affects later steps only: context already injected into history remains, and admitted work, the shared offline queue and server auto-commit are not revoked. This plugin does not start, stop or modify the OpenViking server, and does not replace the official memory plugin.
- React18/React19 checks use the actual production loader and a single host React, without shipping a second copy; passing them does not establish real-profile installation.

## Requirements

- Node.js `>= 24.9.0`
- DSH `>= 0.2.2-rc.5` (no upper bound)
- A reachable OpenViking service
- Official `@openviking/dsh-memory-plugin`: supports 1.0.0+; 1.0.8+ is integrated through its `openvikingMemory` policy service, and earlier shared-flow candidates are selected by architecture contract, not a patch-version list. Isolated baselines cover SHA-512-verified `1.0.0`, `1.0.1`, `1.0.2`, `1.0.8`, `1.0.12`. 0.5.x is no longer supported. The official plugin's own DSH requirements still apply.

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
  session-mode-preferences.ts explicit session mode persistence (including read-only)
  preferences-file.ts   atomic preferences IO, permissions, corruption detection
  commit-tuning*.ts     official commit keys, sources, save and routes
  recall-tuning.ts      official recall keys, product defaults and sources
  mcp-tool-policy.ts    deny sets for the four MCP levels
  mcp-tool-restriction.ts install/lift per-session tool restrictions
  ov-tool-guard.ts      call-time guard and session-off denial
  openviking-gate.ts    bounded official adapter, module identity and wrapper health
  openviking-flow-gate.ts shared-flow read/write gate and context refresh
  openviking-flow-contract.ts minimal nonexecuting shared-flow contract
  client/               DSH pages, pill, tuning cards, styles and i18n
```

## License

Original code in this project is [MIT licensed](LICENSE). OpenViking-derived syntax is kept under Apache-2.0; see [third-party notices](THIRD_PARTY_NOTICES.md).
