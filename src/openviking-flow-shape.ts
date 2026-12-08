/** Audited shared-flow architectures, named by what they do rather than by the
 * release that introduced them. A shape is a complete description of the graph
 * this manager consumes — module edges, exports and every protected grammar —
 * and an artifact is admitted only when one whole shape matches it, so no
 * mixture of shapes from different architectures can be certified by accident.
 * Nothing here is a version gate: a release that changes no protected grammar
 * keeps its shape, and a release that changes any of them needs a new audited
 * shape before the per-session switch is reported available again. */
export type FlowShape = "inline-resume" | "fact-resume" | "compacted-stage";

/** Every architecture audited so far, oldest first. The order carries no
 * meaning: admission is "one shape matches completely", never a fallback. */
export const FLOW_SHAPES: readonly FlowShape[] = ["inline-resume", "fact-resume", "compacted-stage"];
