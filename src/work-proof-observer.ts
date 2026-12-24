import type { FlowHost } from "./openviking-flow-gate.js";
import type { WorkProofObservation } from "./work-proof-store.js";
import { workProofSourceIdOfFlowContext } from "./work-proof-source.js";

/** Host extension read by the official shared flow after every non-tool stage:
 * `host.observe(ctx, outcome)` receives what the stage actually did. Only the
 * in-process DSH host reaches it; hook-script hosts never do. */
export interface ObservedFlowHost extends FlowHost {
  observe?: (ctx: unknown, outcome: unknown) => unknown;
}

export interface WorkProofRecorder {
  record(observation: WorkProofObservation): void;
}

export interface WorkProofObserverHandle {
  isInstalled(): boolean;
  dispose(): void;
}

/** The official recall-core template begins with this sentence inside the
 * injected context block. It is only read to recognise a cached recall block
 * that was delivered without a fresh `outcome.recall`; nothing is stored. */
export const RECALL_CONTEXT_MARKER = "Relevant context from OpenViking.";
const RECALL_CONTEXT_OPENING = `<openviking-context>\n${RECALL_CONTEXT_MARKER}`;

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function positiveCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** What one official flow stage generated for recall. This is deliberately a
 * generation count: the official observer runs before its caller appends the
 * message and before the model sees it, so a later cancel or off switch can
 * still discard a generated block. */
export function recallOutcomeOf(ctx: unknown, outcome: unknown): WorkProofObservation | undefined {
  const context = recordOf(ctx);
  const result = recordOf(outcome);
  if (!context || !result) return undefined;
  const sessionId = context.sessionId;
  if (typeof sessionId !== "string" || sessionId === "" || sessionId.length > 512) return undefined;
  const sourceId = workProofSourceIdOfFlowContext(ctx);
  if (sourceId === undefined) return undefined;

  const recall = recordOf(result.recall);
  if (recall) {
    const stage = typeof recall.stage === "string" ? recall.stage : "";
    if (recall.error || stage === "request_rejected" || stage === "error") return { sessionId, sourceId, recall: "error" };
    if (positiveCount(recall.contentCount) > 0 || stage === "server_assembled" || stage === "ranked") {
      return { sessionId, sourceId, recall: "hit" };
    }
    if (stage === "no_results" || stage === "filtered_out") return { sessionId, sourceId, recall: "miss" };
    // "disabled" and "no_query" are deliberate non-attempts, not recall outcomes.
    return undefined;
  }
  // The official prompt stage reuses its cached recall block for a repeated
  // prompt without calling recall-core again. The block reaching the model is
  // still a recalled context injection, so count it as a hit — but only the
  // prompt stage and only the recall-core template without a `source=`
  // attribute: a session-start profile or archive quoting the same sentence
  // must not look like a recall.
  if (context.stage === "prompt" && typeof result.context === "string" && result.context.includes(RECALL_CONTEXT_OPENING)) {
    return { sessionId, sourceId, recall: "hit" };
  }
  return undefined;
}

/** Install the observer on the shared official host. The wrapper is additive:
 * it chains an existing `observe` implementation and restores the host on
 * dispose only while it still owns the slot. Observation failures must never
 * break the memory flow, so everything is swallowed here. */
export function installWorkProofObserver(
  host: ObservedFlowHost,
  recorder: WorkProofRecorder,
  options: { isActive?: () => boolean } = {},
): WorkProofObserverHandle {
  const previous = typeof host.observe === "function" ? host.observe : undefined;
  let disposed = false;
  const wrapper = function (this: ObservedFlowHost, ctx: unknown, outcome: unknown): unknown {
    try {
      if (!disposed && options.isActive?.() !== false) {
        const observation = recallOutcomeOf(ctx, outcome);
        if (observation) recorder.record(observation);
      }
    } catch { /* counting must not fail the official stage */ }
    return previous?.call(this, ctx, outcome);
  };
  host.observe = wrapper;
  return {
    isInstalled: () => !disposed && host.observe === wrapper,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (host.observe !== wrapper) return;
      if (previous === undefined) delete host.observe;
      else host.observe = previous;
    },
  };
}
