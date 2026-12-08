# OpenViking Manager

OpenViking Manager is a DSH configuration UI for [OpenViking](https://docs.openviking.ai/en/agent-integrations/17-dsh). It manages the local client connection, user keys, and memory settings. Memory sync, commit, and recall remain the job of the official plugin [`@openviking/dsh-memory-plugin`](https://www.npmjs.com/package/@openviking/dsh-memory-plugin).

## Features

- **Connection**: reads, imports, and updates `~/.openviking/ovcli.conf`, and verifies service reachability and user identity. An existing `user_key` is only shown masked.
- **Diagnostics**: checks the format and file permissions of `ovcli.conf` with a one-click permission repair, and reads non-sensitive state from the local `ov.conf`, such as the auth mode.
- **Recovery and initialization**: uses a temporary root key with the official Admin API to list accounts and users, create accounts or users, and regenerate user keys. The root key is never written to a file.
- **Per-session memory modes**: select full or off; the pill shows the mode as an indicator shape (filled circle = full, short grey bar = off, dashed ring = unknown) rather than a label, and explicit off choices survive restart. Ordinary sessions, project subagents and confirmed automation batches all default to full; the "Restricted sessions" card can close subagents or automation, and an off parent also closes its subagents. A stored read-only choice is treated as full after the upgrade (new writes and commits resume); choose off if writes must stay disabled. Off makes the official flow receive `read.skip` for startup, prompt, capture and compaction, so it neither reads nor writes memory. The pill is hidden by default; show it from the "Composer pill" card.
- **MCP tools**: four levels — All, No remember (the default), Read-only, Off. No remember removes only `remember` itself because it takes no peer argument and writes to the user-level space; Read-only also removes the write tools known to this version — remember, write, edit, forget, add_resource, add_skill, set_acl, privacy_upsert, cancel_watch and invoke_mcp_tool; write tools a later server adds need a release. Off hides every OpenViking MCP tool. The levels govern manual calls only: long-term memory does not depend on MCP, and automatic capture, commit and recall keep working against the session's project peer.
- **Defaults that differ from the official plugin**: recall score threshold 0.5 (official 0.35), query expansion off (official auto), request timeout 15000 ms (official 10000), recall limited to this project (official `all`), and `remember` removed from MCP tools (official allows all). These write only officially declared `plugin.dsh` keys or this plugin's preferences, and are skipped when an environment or workspace layer defines them; the repository README has the full table.
- **Project memory isolation**: recall is limited to the current project by default. Projects are told apart by git repository, so one project shares memory across agents and machines while different projects stay isolated.
- **Workspace status**: read-only list of each workspace's resolved peer, the directories sharing its namespace, and the keys declared in the repository's `.openviking` config, including entries that widen isolation. The plugin never writes workspace configuration.
- **Recall tuning**: adjusts the recall score threshold, injection limit, query expansion, excluded URIs, event decay protection, and timeouts. Saving reloads the official plugin automatically; while there are unsaved changes the card notes that the reload commits and archives every open session once, and the note disappears after a successful save.
- **Commit tuning**: adjusts official token threshold, idle seconds and commit-on-compaction. Suggestions only fill a draft and need explicit save. Inherit preserves shared/workspace settings; save and reload outcomes are reported separately.
- **Languages**: follows the DSH language setting, in English and Simplified Chinese.

## Repository

Source, installation, and full documentation on GitHub: <https://github.com/xbzbing/dsh-openviking-manager>
