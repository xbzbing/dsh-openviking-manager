import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebRoute } from "@deepseek-ai/dsh-host-webserver";
import type { CommitTuningPatch, CommitTuningView } from "./commit-tuning.js";
import { parseCommitTuningPatch, RevisionConflictError, saveCommitTuning } from "./commit-tuning-persistence.js";
import { withConfigMutation } from "./config-mutation.js";
import type { RestartResult } from "./openviking-restart.js";
import type { RuntimePlanState } from "./manager-reload-state.js";

interface RouteOptions {
  path: string;
  configPath: string;
  read(req: IncomingMessage): Promise<CommitTuningView & { restartPending: boolean; runtimeState: RuntimePlanState }>;
  officialPackageDir(): string | undefined;
  fileRevision(req: IncomingMessage, revision: string): Promise<string>;
  readJson(req: IncomingMessage): Promise<unknown>;
  writeJson(res: ServerResponse, status: number, body: unknown): void;
  refuse(req: IncomingMessage, res: ServerResponse): boolean;
  restart(req: IncomingMessage): Promise<RestartResult>;
  isRestarting(): boolean;
  onSaved(): void;
  onSaveFailed(): void;
}

/** File saves and reload acknowledgements are separate outcomes. A save holds
 * the cooperating write queue only while it reads and replaces the file. */
export function makeCommitTuningRoute(options: RouteOptions): WebRoute {
  return {
    kind: "exact", path: options.path,
    handler: async (req, res) => {
      if (options.refuse(req, res)) return;
      if (req.method === "GET") {
        try { options.writeJson(res, 200, { ok: true, value: await options.read(req) }); }
        catch { options.writeJson(res, 500, { ok: false, error: "Unable to read commit settings" }); }
        return;
      }
      if (req.method !== "PUT") { options.writeJson(res, 405, { ok: false, error: "method not allowed" }); return; }
      let revision: string;
      let values: CommitTuningPatch;
      try {
        const body = await options.readJson(req);
        if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error();
        const input = body as Record<string, unknown>;
        if (Object.keys(input).length !== 2 || typeof input.revision !== "string" || !/^[a-f0-9]{64}$/.test(input.revision)) throw new Error();
        revision = input.revision;
        values = parseCommitTuningPatch(input.values);
      } catch {
        options.writeJson(res, 400, { ok: false, error: "Invalid commit settings or revision" });
        return;
      }
      try {
        const outcome = await withConfigMutation(options.configPath, async () => {
          if (options.isRestarting()) return { blocked: "restart-in-progress" } as const;
          if ((await options.read(req)).kind !== "ready") return { blocked: "commit-tuning-unavailable" } as const;
          const fileRevision = await options.fileRevision(req, revision);
          const packageDir = options.officialPackageDir();
          const save = await saveCommitTuning(options.configPath, values, fileRevision, packageDir).catch(error => {
            if (!(error instanceof RevisionConflictError)) options.onSaveFailed();
            throw error;
          });
          if (save.changed) options.onSaved();
          return { save };
        });
        if ("blocked" in outcome) {
          options.writeJson(res, 409, { ok: false, code: outcome.blocked, error: outcome.blocked === "restart-in-progress" ? "A plugin restart is already running" : "Official commit settings are unavailable" });
          return;
        }
        const { save } = outcome;
        let restart: RestartResult = { restarted: false, count: 0 };
        if (save.changed) {
          try { restart = await options.restart(req); }
          catch { restart = { restarted: false, count: 0, reason: "restart-failed" }; }
        }
        const { error: _privateError, ...safeRestart } = restart;
        let current;
        try { current = await options.read(req); } catch { /* Persistence is already confirmed; a view failure is separate. */ }
        if (!current || current.kind !== "ready") {
          options.writeJson(res, 200, { ok: true, value: { kind: "unavailable", revision: save.revision,
            reason: "Saved settings are awaiting a readable official configuration", runtimeState: "unknown", restartPending: true,
            save, restart: safeRestart } });
          return;
        }
        options.writeJson(res, 200, { ok: true, value: { ...current, save: { ...save, revision: current.revision }, restart: safeRestart } });
      } catch (error) {
        const conflict = error instanceof RevisionConflictError;
        options.writeJson(res, conflict ? 409 : 500, {
          ok: false,
          ...(conflict ? { code: "config-revision-conflict" } : {}),
          error: conflict ? "Configuration changed; reload before saving" : "Unable to save commit settings",
        });
      }
    },
  };
}
