import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebRoute } from "@deepseek-ai/dsh-host-webserver";
import { readCommitTuning, type CommitTuningView } from "./commit-tuning.js";
import { parseCommitTuningPatch, RevisionConflictError, saveCommitTuning } from "./commit-tuning-persistence.js";
import { withConfigMutation } from "./config-mutation.js";
import type { RestartResult } from "./openviking-restart.js";
import type { RecallTuningEnv, WorkspaceKnobValues } from "./recall-tuning.js";

interface RouteOptions {
  path: string;
  configPath: string;
  env: RecallTuningEnv;
  workspace(req: IncomingMessage): Promise<WorkspaceKnobValues>;
  readJson(req: IncomingMessage): Promise<unknown>;
  writeJson(res: ServerResponse, status: number, body: unknown): void;
  refuse(req: IncomingMessage, res: ServerResponse): boolean;
  restart(): Promise<RestartResult>;
  isRestarting(): boolean;
}

function effective(view: CommitTuningView): string {
  return view.kind === "ready" ? JSON.stringify(Object.values(view.knobs).map(knob => knob.value)) : "unavailable";
}

/** The view is the current file/env plan. A successful reload acknowledges
 * that plan separately; a saved file never masquerades as an applied runtime. */
export function makeCommitTuningRoute(options: RouteOptions): WebRoute {
  let loaded = readCommitTuning(options.configPath, { env: options.env }).then(effective);
  const view = async (req: IncomingMessage) => {
    const value = await readCommitTuning(options.configPath, { env: options.env, workspace: await options.workspace(req) });
    return { ...value, restartPending: effective(value) !== await loaded };
  };
  return {
    kind: "exact", path: options.path,
    handler: async (req, res) => {
      if (options.refuse(req, res)) return;
      if (req.method === "GET") {
        try { options.writeJson(res, 200, { ok: true, value: await view(req) }); }
        catch { options.writeJson(res, 500, { ok: false, error: "Unable to read commit settings" }); }
        return;
      }
      if (req.method !== "PUT") { options.writeJson(res, 405, { ok: false, error: "method not allowed" }); return; }
      let revision: string;
      let values;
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
        await withConfigMutation(options.configPath, async () => {
          if (options.isRestarting()) {
            options.writeJson(res, 409, { ok: false, code: "restart-in-progress", error: "A plugin restart is already running" });
            return;
          }
          const current = await view(req);
          if (current.kind !== "ready") {
            options.writeJson(res, 409, { ok: false, code: "commit-tuning-unavailable", error: "Official commit settings are unavailable" });
            return;
          }
          const save = await saveCommitTuning(options.configPath, values, revision);
          let restart: RestartResult = { restarted: false, count: 0 };
          if (save.changed) {
            try { restart = await options.restart(); }
            catch { restart = { restarted: false, count: 0, reason: "restart-failed" }; }
            if (restart.restarted) loaded = readCommitTuning(options.configPath, { env: options.env }).then(effective);
          }
          const { error: _privateError, ...safeRestart } = restart;
          options.writeJson(res, 200, { ok: true, value: { ...await view(req), save, restart: safeRestart } });
        });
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
