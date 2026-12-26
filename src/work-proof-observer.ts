import type { FlowHost } from "./openviking-flow-gate.js";
import type { ActivityCapabilities, ActivityInput, ActivityReason, ActivityStage } from "./activity-types.js";

const sharedSlot = Symbol.for("dsh-openviking-manager.activity-observer.v1");
interface Owner { observe(ctx: unknown, outcome: unknown): void; changed?: () => void }
interface Dispatch { owners: Set<Owner>; wrapper: NonNullable<ObservedFlowHost["observe"]>; previous?: ObservedFlowHost["observe"] }
export interface ObservedFlowHost extends FlowHost {
  observe?: (ctx: unknown, outcome: unknown) => unknown;
  [sharedSlot]?: Dispatch;
}
export interface WorkProofObserverHandle { isInstalled(): boolean; dispose(): void }

const skips: ReadonlyMap<string, ActivityReason> = new Map([
  ["openviking-manager-disabled", "off"], ["openviking-manager-read-only", "readOnly"], ["disabled", "disabled"],
  ["unconfigured", "unconfigured"], ["bypass", "bypass"], ["subagent", "subagent"],
]);
const stages: ReadonlyMap<string, ActivityStage> = new Map([
  ["start", "start"], ["prompt", "prompt"], ["compactSoon", "compact"], ["compacted", "compact"],
  ["turnEnd", "capture"], ["end", "end"], ["toolCall", "tool"], ["toolResult", "tool"],
]);
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function hasCachedBlock(context: unknown): boolean {
  if (typeof context !== "string") return false;
  let depth = 0;
  for (const match of context.matchAll(/^<openviking-context(?: [^\n<>]*)?>\r?$|^<\/openviking-context>\r?$/gm)) {
    if (match[0].startsWith("</")) { depth = Math.max(0, depth - 1); continue; }
    if (depth++ === 0 && match[0] === "<openviking-context>" && context.startsWith("\nRelevant context from OpenViking.", match.index + match[0].length)) return true;
  }
  return false;
}

export function activityOf(ctx: unknown, outcome: unknown, caps: ActivityCapabilities): ActivityInput[] {
  const context = recordOf(ctx), result = recordOf(outcome);
  const sessionId = context?.nativeSessionId, stage = context?.stage;
  if (!result || typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 512 || typeof stage !== "string") return [];
  if (typeof result.skip === "string" && result.skip) return caps.skip
    ? [{ sessionId, metric: "skip", count: 1, reason: skips.get(result.skip) ?? "other", stage: stages.get(stage) ?? "other" }] : [];
  const rows: ActivityInput[] = [];
  if (stage === "turnEnd" || stage === "end" || stage === "compactSoon") {
    const capture = caps.capture ? recordOf(result.capture) : undefined;
    for (const metric of ["sent", "queued"] as const) {
      const count = capture?.[metric];
      if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) rows.push({ sessionId, metric, count });
    }
    if (caps.commit && result.committed === true && stage !== "turnEnd") {
      rows.push({ sessionId, metric: stage === "end" ? "commitEnd" : "commitCompact", count: 1 });
    }
  }
  if (caps.recall && stage === "prompt") {
    const recall = recordOf(result.recall);
    if (recall) {
      const label = recall.stage;
      const metric = recall.error || label === "error" || label === "request_rejected" ? "recallError"
        : label === "ranked" || label === "server_assembled" ? "recallHit"
        : label === "filtered_out" || label === "no_results" ? "recallMiss" : undefined;
      if (metric) rows.push({ sessionId, metric, count: 1 });
    } else if (result.recall === undefined && hasCachedBlock(result.context)) rows.push({ sessionId, metric: "recallCache", count: 1 });
  }
  return rows;
}

function dispatchFor(host: ObservedFlowHost): Dispatch {
  if (host[sharedSlot]) return host[sharedSlot];
  const previous = host.observe;
  const owners = new Set<Owner>();
  function wrapper(this: ObservedFlowHost, ctx: unknown, outcome: unknown): unknown {
    try {
      if (host.observe === wrapper && owners.size === 1) owners.values().next().value?.observe(ctx, outcome);
    } catch { /* The official flow never depends on telemetry. */ }
    return previous?.call(this, ctx, outcome);
  }
  const dispatch = { previous, owners, wrapper };
  Object.defineProperty(host, sharedSlot, { configurable: true, value: dispatch });
  try { host.observe = wrapper; } catch (error) { delete host[sharedSlot]; throw error; }
  return dispatch;
}

function notify(dispatch: Dispatch): void {
  for (const owner of dispatch.owners) { try { owner.changed?.(); } catch { /* independent telemetry consumers */ } }
}

export function installWorkProofObserver(
  host: ObservedFlowHost, recorder: { record(input: ActivityInput): void },
  options: { capabilities: ActivityCapabilities; isActive?: () => boolean; onOwnershipChange?: () => void },
): WorkProofObserverHandle {
  const dispatch = dispatchFor(host);
  const owner: Owner = {
    changed: options.onOwnershipChange,
    observe(ctx, outcome) {
      if (options.isActive?.() === false) return;
      for (const input of activityOf(ctx, outcome, options.capabilities)) recorder.record(input);
    },
  };
  dispatch.owners.add(owner);
  notify(dispatch);
  return {
    isInstalled: () => dispatch.owners.size === 1 && dispatch.owners.has(owner) && host.observe === dispatch.wrapper,
    dispose() {
      if (!dispatch.owners.delete(owner)) return;
      if (dispatch.owners.size > 0) { notify(dispatch); return; }
      if (host.observe === dispatch.wrapper) {
        if (dispatch.previous === undefined) delete host.observe;
        else host.observe = dispatch.previous;
      }
      if (host[sharedSlot] === dispatch) delete host[sharedSlot];
    },
  };
}
