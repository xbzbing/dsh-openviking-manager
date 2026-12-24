import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { isAbsolute, resolve as resolvePath } from "node:path";
import type { WebRoute } from "@deepseek-ai/dsh-host-webserver";
import { resolveOpenVikingPaths } from "./openviking-paths.js";
import { credentialIsLocalRootKey, discoverLocalOpenViking, readOvconfDshSection } from "./local-discovery.js";
import { loadOvcliConfig, loadOvcliUserKey, readOvcliObject, repairOvcliPermissions, saveOvcliConfig } from "./ovcli-config.js";
import {
  normalizeRecallScope,
  recallScopeView,
  saveRecallScope,
  type RecallScopeEnv,
} from "./recall-scope.js";
import {
  normalizePeerId,
  peerIdView,
  savePeerId,
} from "./recall-peer.js";
import { readMemoryProject, type MemoryProject, type ProjectRisk } from "./memory-project.js";
import {
  normalizePeerSource,
  peerSourceView,
  savePeerSource,
} from "./peer-source.js";
import {
  currentRecallTuning,
  recallTuningInitPatch,
  type WorkspaceKnobValues,
} from "./recall-tuning.js";
import { parseRecallTuningPatch, saveRecallTuning } from "./recall-tuning-persistence.js";
import type { RestartResult } from "./openviking-restart.js";
import { probeOpenViking, type OpenVikingConnection } from "./openviking-client.js";
import { createAccount, createUser, listAccounts, listUsers, rotateUserKey } from "./openviking-admin.js";
import { isSessionOpenVikingEnabled, normalizeSessionId, setOpenVikingEnabled } from "./session-toggle.js";
import { getSessionGateStatus, type SessionGateStatus } from "./session-gate-status.js";
import { isRequestAllowed, normalizedAllowedHosts } from "./http-security.js";
import { checkLatestVersion, readVersionInfo } from "./version.js";
import { makeCommitTuningRoute } from "./commit-tuning-api.js";
import { readConfigSnapshot, withConfigMutation } from "./config-mutation.js";
import { readCommitTuning } from "./commit-tuning.js";
import { RevisionConflictError } from "./commit-tuning-persistence.js";
import { ManagerReloadState, type ReloadPlan } from "./manager-reload-state.js";
import { readOfficialSettings, type OfficialSettingsOptions } from "./official-settings.js";
import type { MemoryAdmission, MemoryMode } from "./session-admission.js";
import { SessionModeRuntimeUnconfirmedError } from "./session-admission-state.js";
import {
  loadUiPreferences,
  parseUiPreferencesPatch,
  resolveUiPreferencesPath,
  saveUiPreferences,
  type UiPreferences,
} from "./ui-preferences.js";
import { readPreferences } from "./preferences-file.js";
import {
  parseWorkProofLedger,
  resolveWorkProofPath,
  emptyWorkProofLedger,
  type WorkProofLedger,
  type WorkProofStore,
} from "./work-proof-store.js";
import {
  fetchWorkProofArchiveTitles,
  fetchWorkProofSnapshot,
  parseWorkProofLimit,
  MAX_WORK_PROOF_LIMIT,
  WorkProofServerError,
  type WorkProofServerSnapshot,
} from "./work-proof-server.js";
import {
  buildWorkProofReport,
  type WorkProofReport,
  type WorkProofServerReport,
} from "./work-proof-report.js";
import { resolveWorkProofSessionTitles, type WorkProofTitleServices } from "./work-proof-titles.js";

export const MANAGER_API_PREFIX = "/plugins/dsh-openviking-manager/api";
/** Sent when an admin operation is attempted before an OpenViking endpoint is saved. */
export const ENDPOINT_NOT_CONFIGURED_CODE = "endpoint-not-configured";
/** The exclude list alone can carry 100 × 512-character URIs (~51 KiB), so a
 * 32 KiB cap made the parser's own maximum unreachable. */
const MAX_BODY_BYTES = 64 * 1024;
const MAX_SESSION_ID_CHARS = 512;
const MAX_CWD_CHARS = 4096;
/** How long a plugin restart may take before the route answers anyway. A
 * fiber restart that neither resolves nor rejects would leave the panel on
 * "reloading" with every control disabled, so the request has to end. */
const RESTART_TIMEOUT_MS = 30_000;
/** Each workspace costs one git identity resolution plus a workspace-layer
 * read, so the list is bounded rather than unbounded work per request. */
const MAX_WORKSPACES = 64;
const SESSION_MODES: readonly MemoryMode[] = ["full", "read-only", "off"];
const TWO_SESSION_MODES: readonly MemoryMode[] = ["full", "off"];

/** Read-only needs the official 1.0.8+ policy service: older versions have no
 * enforcement path that keeps reads while blocking writes. */
function supportsReadOnly(status: SessionGateStatus): boolean {
  return status.available && status.kind === "policy";
}

function sessionModesFor(status: SessionGateStatus): readonly MemoryMode[] {
  return supportsReadOnly(status) ? SESSION_MODES : TWO_SESSION_MODES;
}

/** Keep the persisted choices apart from the modes they currently admit: a
 * read-only default on a runtime without the policy service is persisted but
 * takes effect as fail-closed off. Returning the effective value alone would
 * make an explicit Off look like a no-op and hide the stored choice. */
function uiPreferencesValue(preferences: UiPreferences, status: SessionGateStatus) {
  const modes = sessionModesFor(status);
  const effective = (mode: MemoryMode): MemoryMode => (
    mode === "read-only" && !modes.includes("read-only") ? "off" : mode
  );
  return {
    ...preferences,
    modes,
    effective: {
      subagentMode: effective(preferences.subagentMode),
      automationMode: effective(preferences.automationMode),
    },
  };
}
/** The directory the plugin process resolved its config for, i.e. the project
 * whose workspace layers the applied plugin actually loaded. */
const HOST_CWD = process.cwd();

export interface ManagerApiOptions {
  ovcliPath?: string;
  ovconfPath?: string;
  /** Host-injected reload of the official memory plugin. Absent means the
   * official plugin cannot be restarted in this process (optional peer); the
   * restart route then reports `plugin-unavailable` instead of failing. */
  restartMemoryPlugin?: () => Promise<RestartResult>;
  /** Override the restart budget; tests use a value in the millisecond range. */
  restartTimeoutMs?: number;
  /** Exact mounted official instance binding. Never accepted from HTTP input. */
  commitContext?: () => { input: Record<string, unknown>; officialPackageDir: string; cwd?: string } | undefined;
  /** The sidebar workspaces, as absolute paths. Supplied by the host from
   * `ctx.workspaceRegistry.list()`; `undefined` means "this host cannot
   * enumerate them", and the panel then hides the section instead of
   * pretending the list is empty. */
  workspacePaths?: () => string[] | undefined;
  /** Env layer for the recall-scope view and for resolving which ovcli.conf /
   * ov.conf the official plugin reads; defaults to process.env. Tests pass an
   * explicit object so a machine-level OPENVIKING_* variable cannot leak into
   * assertions. An explicit `ovcliPath` / `ovconfPath` still wins over the env
   * resolution, keeping path-injecting tests fully hermetic. */
  env?: RecallScopeEnv;
  /** This manager's own preferences file; defaults to
   * `$DSH_HOME/plugin-data/dsh-openviking-manager/preferences.json`. */
  preferencesPath?: string;
  /** The installed official package directory. Configuration schema reads stay
   * available from it even when the session gate refuses the artifact, so a
   * contract mismatch cannot take the whole configuration page down. */
  officialPackageDir?: string;
  /** Called after a preferences save so the host can apply the MCP remember
   * policy to its synchronous tool guard without restarting the plugin. */
  onPreferencesSaved?: (preferences: UiPreferences) => void;
  /** Live adapter health, injected by isolated fixtures instead of assuming
   * that an installed package means a working per-session gate. */
  sessionGateStatus?: () => SessionGateStatus;
  /** Called after a per-session choice is in both the durable and runtime
   * tables, so an optional official policy service can re-evaluate it. */
  onSessionModeChanged?: (sessionId: string) => void;
  sessionAdmission?: {
    get(sessionId: string): MemoryAdmission;
    requestedMode?(sessionId: string): MemoryMode | undefined;
    setMode(sessionId: string, mode: MemoryMode): Promise<void>;
  };
  /** Authorities (host names, optionally with a port) this process serves in
   * addition to loopback. The host passes its own bound origin here; a reverse
   * proxy deployment can add its public name through
   * `DSH_OPENVIKING_MANAGER_ALLOWED_HOSTS`. A request whose Host is neither
   * loopback nor listed is refused: accepting any Host would let a DNS
   * rebinding page reach these routes with the browser's same-origin
   * privileges and read the masked key / write the endpoint. */
  allowedHosts?: string[];
  /** In-process recall counters written by the official-flow observer.
   * Without it the route reads the manager-owned ledger file (standalone and
   * isolated route tests). */
  workProofStore?: Pick<WorkProofStore, "snapshot" | "ledgerState">;
  /** Override the ledger path; defaults to
   * `$DSH_HOME/plugin-data/dsh-openviking-manager/work-proof.json`. */
  workProofPath?: string;
  /** Total budget for the server session snapshot. Tests use a small value. */
  workProofTimeoutMs?: number;
  /** Whether the confirmed official flow is attached to the running plugin
   * and exposes the recall observer. A callback lets the host re-check the
   * live gate identity on every report. Only a confirmed miss marks recall
   * counts unavailable. */
  workProofRecallAvailable?: boolean | (() => boolean);
  /** DSH's session services for resolving display titles. Absent in
   * standalone fixtures; the report then shows an untitled label. */
  workProofTitleServices?: () => WorkProofTitleServices;
}

/** Resolve the two config paths this manager operates on. An explicitly
 * supplied path always wins (test injection); otherwise the paths follow the
 * official plugin's `OPENVIKING_CLI_CONFIG_FILE` / `OPENVIKING_CONFIG_FILE`
 * chain so the UI edits the same file the running plugin loads. */
function resolvePaths(options: ManagerApiOptions, env: RecallScopeEnv): { ovcliPath: string; ovconfPath: string } {
  if (options.ovcliPath !== undefined && options.ovconfPath !== undefined) {
    return { ovcliPath: options.ovcliPath, ovconfPath: options.ovconfPath };
  }
  const resolved = resolveOpenVikingPaths(env);
  return {
    ovcliPath: options.ovcliPath ?? resolved.ovcliPath,
    ovconfPath: options.ovconfPath ?? resolved.ovconfPath,
  };
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

/** A successful file write stays successful even if the mounted instance is
 * unavailable during reload. Do not invent a view or leak its read error. */
async function writeSavedPlan(res: ServerResponse, read: () => Promise<unknown>): Promise<void> {
  let value: unknown;
  try { value = await read(); }
  catch {
    writeJson(res, 200, { ok: true, saved: true, value: { kind: "unavailable", runtimeState: "unknown", restartPending: true } });
    return;
  }
  writeJson(res, 200, { ok: true, value });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const item of req) {
    const chunk = item as Buffer;
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw new Error("request body is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function stringAt(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const item = (value as Record<string, unknown>)[key];
  return typeof item === "string" ? item : undefined;
}

function requiredString(value: unknown, key: string): string {
  const item = stringAt(value, key)?.trim();
  if (item === undefined || item === "") throw new Error(`${key} must be a non-empty string`);
  return item;
}

/** One sidebar workspace, resolved: the peer its sessions will use, and
 * whether that namespace is shared with another workspace in the list. */
export interface WorkspaceSummary {
  /** Unknown bindings are not evidence of an empty user-level namespace. */
  available: boolean;
  path: string;
  workspaceRoot: string;
  peer: string;
  peerOrigin: string;
  /** Other workspaces that resolve to the same peer (their paths). */
  sharedWith: string[];
  /** The peer is empty, so this workspace lands in the user-level space that
   * every directory without a peer shares. */
  userLevelSpace: boolean;
  /** Workspace-layer keys this directory declares, e.g. ["peer.id"]. */
  overrides: string[];
  /** Isolation problems for a session in this directory, with the values the
   * UI interpolates. Carried here so the workspace list is the one place that
   * reports them. */
  risks: ProjectRisk[];
}

/** Attach the cross-workspace answer to each resolved project. Two distinct
 * directories under one peer share memories; an empty peer means they share
 * the user-level space with every other empty one. */
export function summarizeWorkspaces(projects: MemoryProject[]): WorkspaceSummary[] {
  return projects.map((project) => {
    const sharedWith = !project.available ? [] : project.peer === ""
      ? projects.filter((other) => other !== project && other.available && other.peer === "").map((other) => other.cwd)
      : projects.filter((other) => other !== project && other.available && other.peer === project.peer).map((other) => other.cwd);
    return {
      available: project.available,
      path: project.cwd,
      workspaceRoot: project.workspaceRoot,
      peer: project.peer,
      peerOrigin: project.peerOrigin,
      sharedWith,
      userLevelSpace: project.available && project.peer === "",
      overrides: project.declarations.map((item) => item.key),
      risks: project.risks,
    };
  });
}

function rejectCrossOrigin(req: IncomingMessage, res: ServerResponse, allowedHosts: ReadonlySet<string>): boolean {
  if (isRequestAllowed(req, allowedHosts)) return false;
  writeJson(res, 403, { error: "same-origin requests only" });
  return true;
}

export function makeManagerRoutes(options: ManagerApiOptions = {}): WebRoute[] {
  const env = options.env ?? process.env;
  const allowedHosts = normalizedAllowedHosts([
    ...(options.allowedHosts ?? []),
    ...(env.DSH_OPENVIKING_MANAGER_ALLOWED_HOSTS ?? "").split(","),
  ]);
  const { ovcliPath, ovconfPath } = resolvePaths(options, env);
  const preferencesPath = options.preferencesPath ?? resolveUiPreferencesPath(env);
  const workProofPath = options.workProofPath ?? resolveWorkProofPath(env);
  const workspaceValuesFor = (project: MemoryProject): WorkspaceKnobValues => {
    return project.resolvedWorkspace ?? {};
  };
  const peerSourceWorkspaceFor = (project: MemoryProject): { value: unknown; layer: string } | undefined => {
    return project.resolvedWorkspace?.["peer.source"];
  };
  const peerIdWorkspaceFor = (project: MemoryProject): { value: unknown; layer: string } | undefined => {
    return project.resolvedWorkspace?.["peer.id"];
  };

  /** Resolve the project `cwd` belongs to. Everything the official loader reads
   * is passed in explicitly — ovcli.conf, ov.conf's legacy `dsh` section, the
   * env — so a test with injected paths never resolves the real user files. */
  const readProject = async (cwd: string): Promise<MemoryProject> => {
    const [ovcli, ovconfDsh, userKey] = await Promise.all([
      readOvcliObject(ovcliPath),
      readOvconfDshSection(ovconfPath),
      loadOvcliUserKey(ovcliPath),
    ]);
    const context = options.commitContext?.();
    const officialPackageDir = context?.officialPackageDir ?? options.officialPackageDir;
    // The schema may be read from the installed package even when no official
    // fiber is mounted; only the commit write path needs the live fiber.
    if (options.commitContext && !context && officialPackageDir === undefined) {
      return readMemoryProject({ cwd, env, ovcli, ovconfDsh, requireOfficialBinding: true });
    }
    const resolved = await readOfficialSettings(ovcli, env, {
      legacy: ovconfDsh, hostInput: context?.input, officialPackageDir, cliPath: ovcliPath,
    }).catch(() => undefined);
    const pinned = resolved ? { peerId: resolved.peerId, source: resolved.peerSource } : { peerId: "", source: "" as const };
    return readMemoryProject({
      cwd,
      env,
      ovcli,
      ovconfDsh,
      hostInput: context?.input,
      cliPath: ovcliPath,
      officialPackageDir,
      rootKeyCredential: await credentialIsLocalRootKey(ovconfPath, userKey),
      pinnedPeer: { peerId: pinned.peerId, source: pinned.source },
    });
  };

  const cwdOf = (req: IncomingMessage): string => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const raw = url.searchParams.get("cwd");
    const candidate = raw === null || raw.trim() === "" ? HOST_CWD : raw.trim();
    if (!isAbsolute(candidate) || candidate.length > MAX_CWD_CHARS) throw new Error("cwd must be an absolute path");
    return resolvePath(candidate);
  };

  let mutationEpoch = 0;
  const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const planFor = async (cwd: string) => {
    const epoch = mutationEpoch;
    const context = options.commitContext?.();
    const livePaths = resolvePaths(options, env);
    const sourceChanged = livePaths.ovcliPath !== ovcliPath || livePaths.ovconfPath !== ovconfPath;
    const [file, legacyFile, project, legacy] = await Promise.all([
      readConfigSnapshot(ovcliPath), readConfigSnapshot(ovconfPath), readProject(cwd), readOvconfDshSection(ovconfPath),
    ]);
    const workspace = workspaceValuesFor(project);
    const commit = sourceChanged || (options.commitContext && !context)
      ? { kind: "unavailable" as const, revision: file.revision, reason: "The mounted official configuration is unavailable" }
      : await readCommitTuning(ovcliPath, { env, workspace, legacy, hostInput: context?.input, officialPackageDir: context?.officialPackageDir });
    const fingerprint = digest({ cwd, epoch, ovcliPath, ovconfPath, livePaths, file: file.revision, legacy: legacyFile.revision,
      env: Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("OPENVIKING_"))),
      context, workspace, commit: commit.kind === "ready" ? commit.knobs : commit.kind });
    const [endFile, endLegacy] = await Promise.all([readConfigSnapshot(ovcliPath), readConfigSnapshot(ovconfPath)]);
    const plan: ReloadPlan = { cwd, fingerprint, confirmable: epoch === mutationEpoch && file.revision === endFile.revision
      && legacyFile.revision === endLegacy.revision && commit.revision === file.revision && !sourceChanged && (!options.commitContext || Boolean(context)) };
    return { plan, commit: { ...commit, revision: fingerprint }, fileRevision: file.revision };
  };
  const reload = new ManagerReloadState({ sample: async cwd => (await planFor(cwd)).plan,
    restart: options.restartMemoryPlugin, timeoutMs: options.restartTimeoutMs ?? RESTART_TIMEOUT_MS });
  const runtimeStateFor = async (cwd: string) => reload.state((await planFor(cwd)).plan);
  const officialOptions = async (): Promise<OfficialSettingsOptions> => {
    const context = options.commitContext?.();
    const currentPaths = resolvePaths(options, env);
    if (currentPaths.ovcliPath !== ovcliPath || currentPaths.ovconfPath !== ovconfPath) throw new Error("The configuration source changed");
    const officialPackageDir = context?.officialPackageDir ?? options.officialPackageDir;
    return {
      legacy: await readOvconfDshSection(ovconfPath),
      hostInput: context?.input,
      officialPackageDir,
      // With a required mounted binding absent and no directory to read, use
      // the built-in key set instead of the manager's own installed copy.
      fallbackOnly: officialPackageDir === undefined && options.commitContext !== undefined,
      cliPath: ovcliPath,
    };
  };
  const commitView = async (req: IncomingMessage) => {
    const sample = await planFor(cwdOf(req));
    return { ...sample.commit, ...reload.state(sample.plan) };
  };
  const scopeView = async (cwd: string) => ({
    ...await recallScopeView(ovcliPath, { ...await officialOptions(), env, loadedScope: "all", project: await readProject(cwd) }),
    ...await runtimeStateFor(cwd),
  });
  const tuningView = async (cwd: string) => {
    const project = await readProject(cwd);
    const current = await currentRecallTuning(ovcliPath, env, workspaceValuesFor(project), await officialOptions());
    return { ...current, initPatch: recallTuningInitPatch(current), ...await runtimeStateFor(cwd) };
  };
  const peerView = async (cwd: string) => {
    const project = await readProject(cwd);
    return { ...await peerIdView(ovcliPath, { ...await officialOptions(), env, loadedPeerId: "", project, workspace: peerIdWorkspaceFor(project) }), ...await runtimeStateFor(cwd) };
  };
  const sessionValue = (sessionId: string) => {
    const status = (options.sessionGateStatus ?? getSessionGateStatus)();
    const policy = options.sessionAdmission?.get(sessionId);
    const requestedMode = options.sessionAdmission?.requestedMode?.(sessionId);
    const modes = sessionModesFor(status);
    return {
      sessionId, enabled: policy ? policy.mode !== "off" : isSessionOpenVikingEnabled(sessionId),
      available: status.available,
      modes,
      ...(policy ? { mode: policy.mode, reason: policy.reason, canRead: policy.canRead, canWrite: policy.canWrite } : {}),
      // Keep the stored read-only choice visible when capability loss makes
      // the effective mode off; otherwise choosing the displayed off would
      // look like a no-op instead of replacing the saved read-only choice.
      ...(requestedMode === undefined ? {} : { requestedMode }),
      ...(!status.available ? { reason: status.reason } : {}),
    };
  };
  const routes: WebRoute[] = [
    makeCommitTuningRoute({
      path: `${MANAGER_API_PREFIX}/commit-tuning`, configPath: ovcliPath,
      read: commitView, officialPackageDir: () => options.commitContext?.()?.officialPackageDir,
      fileRevision: async (req, revision) => {
        const sample = await planFor(cwdOf(req));
        if (sample.commit.revision !== revision || !sample.plan.confirmable) throw new RevisionConflictError();
        return sample.fileRevision;
      },
      readJson, writeJson, refuse: (req, res) => rejectCrossOrigin(req, res, allowedHosts),
      restart: req => reload.restart(cwdOf(req)), isRestarting: () => reload.isRestarting(), onSaved: () => { mutationEpoch++; },
    }),
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/discovery`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method !== "GET") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          writeJson(res, 200, { ok: true, value: await discoverLocalOpenViking({ ovcliPath, ovconfPath }) });
        } catch (error) {
          writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : "Unable to discover local OpenViking configuration" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/config`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method === "GET") {
          try {
            writeJson(res, 200, { ok: true, value: await loadOvcliConfig(ovcliPath) });
          } catch (error) {
            writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : "Unable to read ovcli.conf" });
          }
          return;
        }
        if (req.method !== "PUT") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          const body = await readJson(req);
          const url = stringAt(body, "url");
          const account = stringAt(body, "account");
          const user = stringAt(body, "user");
          const apiKey = stringAt(body, "apiKey");
          if (url === undefined || account === undefined || user === undefined) {
            writeJson(res, 400, { error: "url, account, and user must be strings" });
            return;
          }
          const before = await loadOvcliConfig(ovcliPath);
          const config = await saveOvcliConfig(ovcliPath, { url, account, user, ...(apiKey === undefined ? {} : { apiKey }) });
          // A blank key preserves the stored one only while the endpoint
          // origin stays the same. Tell the UI when the save retired it, so the
          // empty masked field is explained instead of looking like data loss.
          const keyCleared = before.kind === "ready" && before.config.apiKeySet && !config.apiKeySet;
          writeJson(res, 200, { ok: true, value: { kind: "ready", config, permissionWarning: false, keyCleared } });
        } catch (error) {
          writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : "Unable to save ovcli.conf" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/probe`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method !== "POST") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          const current = await loadOvcliConfig(ovcliPath);
          if (current.kind !== "ready") {
            writeJson(res, 409, { ok: false, error: "A valid ovcli.conf is required before connection verification" });
            return;
          }
          const body = await readJson(req);
          const suppliedKey = stringAt(body, "apiKey");
          const apiKey = suppliedKey === undefined || suppliedKey === "" ? await loadOvcliUserKey(ovcliPath) : suppliedKey;
          const probe = await probeOpenViking({
            url: current.config.url,
            apiKey,
            account: current.config.account,
            user: current.config.user,
          });
          writeJson(res, 200, { ok: true, value: probe });
        } catch (error) {
          writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : "Unable to verify OpenViking connection" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/admin`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method !== "POST") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          const body = await readJson(req);
          const operation = requiredString(body, "operation");
          const rootApiKey = requiredString(body, "rootApiKey");
          // Reject an unknown operation before its fields: otherwise a typo
          // reports "accountId is required" instead of the real problem.
          if (!["accounts", "users", "create-account", "create-user", "rotate-user-key"].includes(operation)) {
            writeJson(res, 400, { ok: false, error: "unsupported admin operation" });
            return;
          }
          const current = await loadOvcliConfig(ovcliPath);
          const endpoint = current.kind === "ready" ? current.config.url : stringAt(body, "url")?.trim();
          if (endpoint === undefined || endpoint === "") {
            writeJson(res, 409, { ok: false, code: ENDPOINT_NOT_CONFIGURED_CODE, error: "Save the OpenViking endpoint before running this management operation" });
            return;
          }
          if (operation === "accounts") {
            writeJson(res, 200, { ok: true, value: { operation, accounts: await listAccounts(endpoint, rootApiKey) } });
            return;
          }
          const accountId = requiredString(body, "accountId");
          if (operation === "users") {
            writeJson(res, 200, { ok: true, value: { operation, users: await listUsers(endpoint, rootApiKey, accountId) } });
            return;
          }
          const userId = requiredString(body, "userId");
          if (operation === "create-account") {
            const created = await createAccount(endpoint, rootApiKey, accountId, userId);
            writeJson(res, 200, { ok: true, value: { operation, created } });
            return;
          }
          if (operation === "create-user") {
            const created = await createUser(endpoint, rootApiKey, accountId, userId);
            writeJson(res, 200, { ok: true, value: { operation, created } });
            return;
          }
          if (operation === "rotate-user-key") {
            const userKey = await rotateUserKey(endpoint, rootApiKey, accountId, userId);
            writeJson(res, 200, { ok: true, value: { operation, userKey } });
            return;
          }
        } catch (error) {
          writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : "OpenViking admin request failed" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/session-toggle`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method === "GET") {
          const url = new URL(req.url ?? "/", "http://localhost");
          const sessionId = normalizeSessionId(url.searchParams.get("sessionId"));
          if (sessionId === undefined || sessionId.length > MAX_SESSION_ID_CHARS) {
            writeJson(res, 400, { ok: false, error: "sessionId must be a non-empty string" });
            return;
          }
          writeJson(res, 200, { ok: true, value: sessionValue(sessionId) });
          return;
        }
        if (req.method !== "PUT") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          const body = await readJson(req);
          const sessionId = normalizeSessionId(stringAt(body, "sessionId"));
          if (sessionId === undefined || sessionId.length > MAX_SESSION_ID_CHARS) {
            writeJson(res, 400, { ok: false, error: "sessionId must be a non-empty string" });
            return;
          }
          const input = body as Record<string, unknown>;
          const mode = input.mode;
          if (Object.keys(input).some(key => key !== "sessionId" && key !== "mode" && key !== "enabled")
            || Object.hasOwn(input, "mode") === Object.hasOwn(input, "enabled")) {
            writeJson(res, 400, { ok: false, error: "Provide exactly one of enabled or mode" });
            return;
          }
          const nextMode = mode === undefined && typeof input.enabled === "boolean" ? (input.enabled ? "full" : "off") : mode;
          if (nextMode !== "full" && nextMode !== "read-only" && nextMode !== "off") {
            writeJson(res, 400, { ok: false, error: "Provide enabled boolean or full/read-only/off mode" });
            return;
          }
          const status = (options.sessionGateStatus ?? getSessionGateStatus)();
          if (!status.available) {
            writeJson(res, 409, { ok: false, code: "session-gate-unavailable", error: "The OpenViking session gate is unavailable", value: {
              sessionId, enabled: isSessionOpenVikingEnabled(sessionId), available: false, modes: sessionModesFor(status), reason: status.reason,
            } });
            return;
          }
          if (nextMode === "read-only" && !supportsReadOnly(status)) {
            writeJson(res, 409, { ok: false, code: "session-mode-unsupported", error: "Read-only mode requires the official OpenViking 1.0.8+ policy service", value: sessionValue(sessionId) });
            return;
          }
          if (options.sessionAdmission) {
            try {
              await options.sessionAdmission.setMode(sessionId, nextMode);
            } catch (error) {
              // The mode is already on disk; only the runtime table could not be
              // re-read. Reporting a plain save failure would hide the write and
              // contradict the file, so answer with the state the runtime keeps
              // (fail-closed off) plus a code the composer can explain.
              if (error instanceof SessionModeRuntimeUnconfirmedError) {
                writeJson(res, 409, { ok: false, code: "session-mode-unconfirmed", error: error.message, value: sessionValue(sessionId) });
                return;
              }
              throw error;
            }
          }
          setOpenVikingEnabled(sessionId, nextMode !== "off");
          try { options.onSessionModeChanged?.(sessionId); } catch { /* best-effort live policy notification */ }
          // Sample capability and runtime after the awaited set: a provider
          // can disappear while the save is pending. Do not advertise a mode
          // the just-completed response can no longer enforce.
          const completed = sessionValue(sessionId);
          writeJson(res, 200, { ok: true, value: completed });
        } catch (error) {
          writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : "Unable to update the session toggle" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/ui-preferences`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method === "GET") {
          try {
            const preferences = await loadUiPreferences(preferencesPath);
            // Sample when serializing: the gate may have changed while the
            // preferences file was being read.
            const status = (options.sessionGateStatus ?? getSessionGateStatus)();
            writeJson(res, 200, { ok: true, value: uiPreferencesValue(preferences, status) });
          } catch (error) {
            // A file that exists but cannot be read is reported, not replaced by
            // the defaults: the route must never look like the user chose them.
            writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : "Unable to read preferences" });
          }
          return;
        }
        if (req.method !== "PUT") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        let patch;
        try {
          patch = parseUiPreferencesPatch(await readJson(req));
        } catch (error) {
          writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : "Invalid preferences" });
          return;
        }
        const status = (options.sessionGateStatus ?? getSessionGateStatus)();
        if ((patch.subagentMode === "read-only" || patch.automationMode === "read-only") && !supportsReadOnly(status)) {
          let value: unknown;
          try {
            value = uiPreferencesValue(await loadUiPreferences(preferencesPath),
              (options.sessionGateStatus ?? getSessionGateStatus)());
          } catch { /* a damaged file is reported by the normal read/write paths */ }
          writeJson(res, 409, {
            ok: false, code: "session-mode-unsupported",
            error: "Read-only restricted defaults require the official OpenViking 1.0.8+ policy service",
            ...(value === undefined ? { value: { modes: sessionModesFor((options.sessionGateStatus ?? getSessionGateStatus)()) } } : { value }),
          });
          return;
        }
        try {
          const saved = await saveUiPreferences(preferencesPath, patch);
          try {
            options.onPreferencesSaved?.(saved);
          } catch {
            // The file is already saved; a host bookkeeping failure must not
            // turn a successful save into a 500. The next save or restart
            // re-applies the value.
          }
          // The capability can change while the save awaits disk I/O and the
          // host callback. The response must describe the state at completion.
          writeJson(res, 200, { ok: true, value: uiPreferencesValue(saved,
            (options.sessionGateStatus ?? getSessionGateStatus)()) });
        } catch (error) {
          writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : "Unable to save preferences" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/repair-permissions`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method !== "POST") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          await repairOvcliPermissions(ovcliPath);
          writeJson(res, 200, { ok: true, value: await loadOvcliConfig(ovcliPath) });
        } catch (error) {
          writeJson(res, 403, { ok: false, error: error instanceof Error ? error.message : "Unable to repair file permissions" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/version`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method !== "GET") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        // A remote check only runs when the caller explicitly asks for it;
        // the default GET stays offline and returns the local version view.
        const url = new URL(req.url ?? "/", "http://localhost");
        const wantsRemote = url.searchParams.get("check") === "1";
        try {
          const value = wantsRemote ? await checkLatestVersion() : await readVersionInfo();
          writeJson(res, 200, { ok: true, value });
        } catch (error) {
          writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : "Unable to read version information" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/recall-scope`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method === "GET") {
          try {
            writeJson(res, 200, { ok: true, value: await scopeView(cwdOf(req)) });
          } catch (error) {
            writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : "Unable to read the memory isolation setting" });
          }
          return;
        }
        if (req.method !== "PUT") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          const body = await readJson(req);
          const scope = normalizeRecallScope(stringAt(body, "scope"));
          if (scope === undefined) {
            writeJson(res, 400, { ok: false, error: 'scope must be "all" or "actor"' });
            return;
          }
          const cwd = cwdOf(req);
          await saveRecallScope(ovcliPath, scope);
          await writeSavedPlan(res, () => scopeView(cwd));
        } catch (error) {
          writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : "Unable to save the memory isolation setting" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/recall-tuning`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method === "GET") {
          try {
            writeJson(res, 200, { ok: true, value: await tuningView(cwdOf(req)) });
          } catch (error) {
            writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : "Unable to read the recall tuning settings" });
          }
          return;
        }
        if (req.method !== "PUT") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          // Only official keys, only through the official config face, and only
          // after the value domain of config-schema has been checked.
          const patch = parseRecallTuningPatch(await readJson(req));
          const cwd = cwdOf(req);
          await saveRecallTuning(ovcliPath, patch);
          await writeSavedPlan(res, () => tuningView(cwd));
        } catch (error) {
          writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : "Unable to save the recall tuning settings" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/recall-peer`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method === "GET") {
          try {
            writeJson(res, 200, { ok: true, value: await peerView(cwdOf(req)) });
          } catch (error) {
            writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : "Unable to read the actor peer id" });
          }
          return;
        }
        if (req.method !== "PUT") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          // Only the official `plugin.peerId` key, and only after the value has
          // been validated against the server's peer-id charset.
          const body = await readJson(req);
          const peerId = normalizePeerId(stringAt(body, "peerId"));
          const cwd = cwdOf(req);
          await savePeerId(ovcliPath, peerId);
          await writeSavedPlan(res, () => peerView(cwd));
        } catch (error) {
          writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : "Unable to save the actor peer id" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/recall-peer/derive`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method !== "GET") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          const project = await readProject(cwdOf(req));
          writeJson(res, 200, {
            ok: true,
            value: { peerId: project.peer, origin: project.peerOrigin, project },
          });
        } catch (error) {
          writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : "Unable to derive the peer id" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/peer-source`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method === "GET") {
          try {
            const cwd = cwdOf(req);
            const project = await readProject(cwd);
            writeJson(res, 200, { ok: true, value: { ...await peerSourceView(ovcliPath, { ...await officialOptions(), env, workspace: peerSourceWorkspaceFor(project) }),
              ...await runtimeStateFor(cwd) } });
          } catch {
            writeJson(res, 500, { ok: false, error: "Unable to read the peer source rule" });
          }
          return;
        }
        if (req.method !== "PUT") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          // The value domain is the official `peer.source`: a preset name, a
          // template, or a list of templates tried in order.
          const body = await readJson(req);
          const value = normalizePeerSource((body as Record<string, unknown> | null)?.peerSource);
          const cwd = cwdOf(req);
          await savePeerSource(ovcliPath, value);
          await writeSavedPlan(res, async () => {
            const project = await readProject(cwd);
            return { ...await peerSourceView(ovcliPath, { ...await officialOptions(), env, workspace: peerSourceWorkspaceFor(project) }), ...await runtimeStateFor(cwd) };
          });
        } catch {
          writeJson(res, 400, { ok: false, error: "Unable to save the peer source rule" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/workspaces`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method !== "GET") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          const paths = options.workspacePaths?.();
          const all = paths ?? [];
          const projects = await Promise.all(all.slice(0, MAX_WORKSPACES).map((path) => readProject(path)));
          writeJson(res, 200, {
            ok: true,
            value: {
              available: paths !== undefined,
              truncated: all.length > MAX_WORKSPACES,
              workspaces: summarizeWorkspaces(projects),
            },
          });
        } catch (error) {
          writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : "Unable to list the workspaces" });
        }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/recall-scope/restart`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method !== "POST") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          const result = await reload.restart(cwdOf(req));
          if (result.reason === "restart-in-progress") {
            writeJson(res, 409, { ok: false, code: "restart-in-progress", error: "A plugin restart is already running" });
            return;
          }
          const { error: _privateError, ...safeResult } = result;
          writeJson(res, 200, { ok: true, value: safeResult });
        } catch { writeJson(res, 500, { ok: false, error: "Unable to restart the official memory plugin" }); }
      },
    },
    {
      kind: "exact",
      path: `${MANAGER_API_PREFIX}/work-proof`,
      handler: async (req, res) => {
        if (rejectCrossOrigin(req, res, allowedHosts)) return;
        if (req.method !== "GET") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }
        try {
          const url = new URL(req.url ?? "/", "http://localhost");
          const limit = parseWorkProofLimit(url.searchParams.get("limit"));
          if (limit === undefined) {
            writeJson(res, 400, { ok: false, error: `limit must be an integer from 1 to ${MAX_WORK_PROOF_LIMIT}` });
            return;
          }
          const generatedAt = new Date().toISOString();
          let ledger: WorkProofLedger;
          let ledgerState: WorkProofReport["ledger"]["state"] = "ok";
          try {
            if (options.workProofStore) {
              ledger = options.workProofStore.snapshot();
              ledgerState = options.workProofStore.ledgerState;
            } else {
              ledger = parseWorkProofLedger(await readPreferences(workProofPath), generatedAt);
            }
          } catch {
            // A damaged counters file must not take down the report or be
            // mistaken for configuration: report it and show server facts.
            ledger = emptyWorkProofLedger(generatedAt);
            ledgerState = "unreadable";
          }
          let snapshot: WorkProofServerSnapshot | undefined;
          let workProofConnection: OpenVikingConnection | undefined;
          let server: WorkProofServerReport = { state: "not-configured" };
          try {
            const current = await loadOvcliConfig(ovcliPath);
            if (current.kind === "ready") {
              const apiKey = await loadOvcliUserKey(ovcliPath);
              const connection: OpenVikingConnection = {
                url: current.config.url,
                apiKey,
                account: current.config.account,
                user: current.config.user,
              };
              try {
                snapshot = await fetchWorkProofSnapshot(connection, {
                  limit,
                  totalTimeoutMs: options.workProofTimeoutMs,
                  extraSessionIds: ledger.sessions.map((session) => session.sessionId),
                });
                workProofConnection = connection;
                server = {
                  state: "ok",
                  truncated: snapshot.truncated,
                  limit,
                  totalSessions: snapshot.totalSessions,
                  failed: snapshot.failed,
                  fetchedAt: snapshot.fetchedAt,
                };
              } catch (error) {
                server = { state: "error", error: error instanceof WorkProofServerError ? error.message : "unreachable" };
              }
            }
          } catch {
            server = { state: "error", error: "config-unreadable" };
          }
          let recallAvailable = true;
          try {
            const configured = options.workProofRecallAvailable;
            recallAvailable = typeof configured === "function" ? configured() === true : configured !== false;
          } catch {
            recallAvailable = false;
          }
          const report = buildWorkProofReport({
            generatedAt,
            ledger,
            ledgerState,
            recallState: recallAvailable ? "ok" : "unavailable",
            snapshot,
            server,
          });
          let sessionTitles: ReadonlyMap<string, string> | undefined;
          if (options.workProofTitleServices) {
            try {
              sessionTitles = await resolveWorkProofSessionTitles(
                report.sessions.map((session) => session.sessionId),
                options.workProofTitleServices(),
              );
            } catch {
              // Titles are presentation only; a host lookup failure keeps
              // the counts and falls back to the untitled label.
            }
          }
          let value = sessionTitles === undefined ? report : {
            ...report,
            sessions: report.sessions.map((session) => ({
              ...session,
              sessionTitle: sessionTitles?.get(session.sessionId) ?? null,
            })),
          };
          if (options.workProofTitleServices && workProofConnection) {
            const missing = value.sessions.filter((session) => session.sessionTitle === null).map((session) => session.sessionId);
            if (missing.length > 0) {
              try {
                const archiveTitles = await fetchWorkProofArchiveTitles(workProofConnection, missing);
                if (archiveTitles.size > 0) {
                  value = {
                    ...value,
                    sessions: value.sessions.map((session) => session.sessionTitle === null
                      ? { ...session, sessionTitle: archiveTitles.get(session.sessionId) ?? null }
                      : session),
                  };
                }
              } catch {
                // Archive names are a fallback; keep counts and local titles.
              }
            }
          }
          writeJson(res, 200, { ok: true, value });
        } catch {
          writeJson(res, 500, { ok: false, error: "Unable to build the work-proof report" });
        }
      },
    },
  ];
  return routes.map((route): WebRoute => {
    // Only handlers that rewrite the file join the queue. The reload endpoint
    // has its own guard and can stay in flight for a long time, so holding the
    // write queue there would deadlock an ordinary save behind it.
    const configRoutes = ["/config", "/recall-scope", "/recall-tuning", "/recall-peer", "/peer-source"];
    const preferences = route.path === `${MANAGER_API_PREFIX}/ui-preferences`;
    if (!preferences && !configRoutes.some(suffix => route.path === `${MANAGER_API_PREFIX}${suffix}`)) return route;
    const handler = route.handler;
    return { ...route, handler: async (req, res) => {
      if (req.method === "GET") return handler(req, res);
      // Writes from the different cards take turns on one file. A reload
      // already in flight does not reject an ordinary save: the existing
      // config page deliberately keeps working while a background reload
      // settles, and only a save that itself reloads (commit tuning) waits.
      await withConfigMutation(preferences ? preferencesPath : ovcliPath, async () => {
        const currentPaths = resolvePaths(options, env);
        if (!preferences && (currentPaths.ovcliPath !== ovcliPath || currentPaths.ovconfPath !== ovconfPath)) {
          if (rejectCrossOrigin(req, res, allowedHosts)) return;
          writeJson(res, 409, { ok: false, code: "config-source-changed", error: "The configuration source changed; reload this manager before saving" });
          return;
        }
        const before = preferences ? undefined : await readConfigSnapshot(ovcliPath).catch(() => undefined);
        await handler(req, res);
        if (before && (await readConfigSnapshot(ovcliPath)).revision !== before.revision) mutationEpoch++;
      });
    } };
  });
}
