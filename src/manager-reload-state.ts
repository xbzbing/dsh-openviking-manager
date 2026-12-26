import type { RestartResult } from "./openviking-restart.js";
import { performance } from "node:perf_hooks";

export type RuntimePlanState = "unknown" | "pending" | "confirmed-plan";
export interface ReloadPlan { cwd: string; fingerprint: string; confirmable: boolean }

/** Process-local reload ownership and conservative plan acknowledgements.
 * A reload acknowledges only its PRE-DISPATCH sample, never a later file read.
 * This is not a view of the official plugin's private per-cwd config cache. */
export class ManagerReloadState {
  private attempt: { expired: boolean; dispatched: boolean } | undefined;
  private readonly acknowledged = new Map<string, string>();
  constructor(private readonly options: {
    sample(cwd: string): Promise<ReloadPlan>;
    restart?: () => Promise<RestartResult>;
    timeoutMs: number;
    onDispatchResult?: (result: RestartResult) => void;
  }) {}

  isRestarting(): boolean { return this.attempt !== undefined; }
  state(plan: ReloadPlan): { restartPending: boolean; runtimeState: RuntimePlanState } {
    const loaded = this.acknowledged.get(plan.cwd);
    const runtimeState = loaded === undefined ? "unknown" : plan.confirmable && loaded === plan.fingerprint ? "confirmed-plan" : "pending";
    return { restartPending: runtimeState !== "confirmed-plan", runtimeState };
  }

  async restart(cwd: string): Promise<RestartResult> {
    // Check and acquire synchronously, before sampling or dispatch can await.
    if (this.attempt) return { restarted: false, count: 0, reason: "restart-in-progress" };
    if (!this.options.restart) return { restarted: false, count: 0, reason: "plugin-unavailable" };
    const attempt = { expired: false, dispatched: false };
    const budget = this.options.timeoutMs;
    const deadline = performance.now() + budget;
    this.attempt = attempt;
    const operation = (async (): Promise<RestartResult> => {
      let plan: ReloadPlan | undefined;
      try {
        try { plan = await this.options.sample(cwd); } catch { /* Unknown plans never become acknowledgements. */ }
        // A budget exhausted before dispatch must not later cause a costly
        // final commit. Its stale cleanup also cannot release a newer owner.
        if (attempt.expired || performance.now() >= deadline) return { restarted: false, count: 0, reason: "restart-timeout" };
        attempt.dispatched = true;
        const result = await this.options.restart!();
        if (result.restarted && plan?.confirmable) {
          this.acknowledged.delete(plan.cwd);
          this.acknowledged.set(plan.cwd, plan.fingerprint);
          // Request cwd is bounded, but an instance can visit many directories.
          // Eviction returns to unknown rather than keeping unbounded history.
          if (this.acknowledged.size > 64) this.acknowledged.delete(this.acknowledged.keys().next().value!);
        }
        return result;
      } catch { return { restarted: false, count: 0, reason: "restart-failed" }; }
      finally { if (this.attempt === attempt) this.attempt = undefined; }
    })();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<RestartResult>(resolve => {
      timer = setTimeout(() => {
        attempt.expired = true;
        if (!attempt.dispatched && this.attempt === attempt) this.attempt = undefined;
        resolve({ restarted: false, count: 0, reason: "restart-timeout" });
      }, budget);
      timer.unref?.();
    });
    try {
      const result = await Promise.race([operation, timeout]);
      if (attempt.dispatched) this.options.onDispatchResult?.(result);
      return result;
    }
    finally { if (timer) clearTimeout(timer); }
    // Only an already-dispatched timeout retains its fence until settlement.
  }
}
