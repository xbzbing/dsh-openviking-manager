import { readFileSync, statSync } from "node:fs";
import { parseModule, requireExports } from "./openviking-contract-ast.js";
import { verifyStageContract } from "./openviking-stage-contract.js";
import { verifyHelperContract } from "./openviking-helper-contract.js";
import { verifyProfileContract } from "./openviking-profile-contract.js";
import { verifyWiringContract } from "./openviking-wiring-contract.js";
import { verifyModuleBoundary } from "./openviking-module-verifier.js";

export type ContractResult =
  | { kind: "compatible"; contract: "shared-flow-read-v1" }
  | { kind: "unavailable"; reason: "contract-mismatch" | "adapter-unavailable" };

// These are module edges of the audited DSH consumption graph, not release
// hashes. Downstream stage implementations are reached only after the proven
// skip join; eager factories and callbacks on either side of it are checked.
const IMPORTS: Record<string, string[]> = {
  "index.mjs": ["./config.mjs", "./decode.mjs", "./host.mjs", "./mcp.mjs", "./shared/flow/index.mjs", "./skills.mjs", "./uri-guard.mjs"],
  "host.mjs": ["@deepseek-ai/dsh-llm", "./compressor.mjs", "./config.mjs", "./decode.mjs", "./session-id.mjs", "./shared/uri-guard.mjs"],
  "config.mjs": ["./shared/plugin-config.mjs", "./shared/credentials.mjs"],
  "session-id.mjs": ["node:crypto", "./shared/session-model.mjs"],
  "decode.mjs": ["./shared/capture-utils.mjs"],
  "shared/flow/index.mjs": ["node:fs", "../agent-hook-runtime.mjs", "../capture-utils.mjs", "../session-model.mjs", "./capture.mjs", "./pointer.mjs", "./prompt.mjs", "./start.mjs", "./tool.mjs"],
  "shared/flow/prompt.mjs": ["../agent-hook-runtime.mjs", "../capture-utils.mjs", "./notes.mjs", "./pointer.mjs", "./start.mjs"],
  "shared/flow/start.mjs": ["../agent-hook-runtime.mjs", "../capture-utils.mjs", "../profile-inject.mjs", "./pointer.mjs"],
  "shared/flow/pointer.mjs": ["../capture-utils.mjs", "../session-history-pointer.mjs"],
  "shared/flow/tool.mjs": ["../agent-hook-runtime.mjs", "../session-model.mjs", "../uri-guard.mjs"],
  "shared/agent-hook-runtime.mjs": ["node:crypto", "node:fs/promises", "node:os", "node:path", "./debug-log.mjs", "./batch-send.mjs", "./ov-http.mjs", "./input-filters.mjs", "./pending-queue.mjs", "./profile-inject.mjs", "./recall-core.mjs", "./plugin-config.mjs", "./retryable.mjs", "./session-model.mjs", "./workspace-peer.mjs"],
  "shared/session-model.mjs": [],
  "shared/ov-http.mjs": ["./mcp-proxy-config.mjs"],
  "shared/debug-log.mjs": ["node:fs", "node:path"],
  "shared/mcp-proxy-config.mjs": ["node:os", "node:path", "./credentials.mjs"],
  "shared/capture-utils.mjs": ["./input-filters.mjs"],
};
export const FLOW_CONTRACT_FILES = Object.freeze(Object.keys(IMPORTS));
const EXPORTS: Record<string, string[]> = {
  "index.mjs": ["apply", "name", "inject"],
  "host.mjs": ["pluginMessage"],
  "config.mjs": ["resolveConfig", "MCP_SERVER_NAME", "PLUGIN_VERSION"],
  "session-id.mjs": ["deriveDshSessionId"],
  "decode.mjs": ["OPENVIKING_PLUGIN_KIND", "OPENVIKING_PLUGIN_SOURCE", "promptText", "decode"],
  "shared/flow/index.mjs": ["runStage", "stageOf", "isWriteStage"],
  "shared/flow/prompt.mjs": ["promptSubmit"],
  "shared/flow/start.mjs": ["sessionStart", "profileBlock", "contextBlock", "archiveBlock"],
  "shared/flow/pointer.mjs": ["contextEvent", "reachesModel", "deferContext", "deliverPointer"],
  "shared/flow/tool.mjs": ["toolCall", "nativeSessionId", "eventSessionId"],
  "shared/agent-hook-runtime.mjs": ["createAgentLogger", "resolveAgentCwd", "resolveNativeSessionId", "makeAgentFetchJSON", "buildAgentProfile", "stableHash", "recallDetailsForPrompt", "shouldBypassAgent"],
  "shared/session-model.mjs": ["isBypassed", "deriveHarnessSessionId"],
  "shared/ov-http.mjs": ["createOvHttp"],
  "shared/debug-log.mjs": ["createLogger"],
  "shared/mcp-proxy-config.mjs": ["parseExtraHeaders"],
  "shared/capture-utils.mjs": ["isCaptureEnabled"],
};

/** Nonexecuting package verification; no official import happens on failure. */
export function verifySharedFlowContract(entry: string): ContractResult {
  const files: Record<string, string> = {};
  try {
    const actual = new URL(entry);
    // The module that will be imported must be the module we inspect. A
    // neighbouring index cannot certify an exports target named alternate.mjs.
    if (actual.protocol !== "file:" || actual.href !== new URL("index.mjs", actual).href) return { kind: "unavailable", reason: "contract-mismatch" };
    let size = 0;
    for (const file of Object.keys(IMPORTS)) {
      const url = new URL(file, entry);
      const bytes = statSync(url).size;
      if (bytes > 1_000_000 || (size += bytes) > 4_000_000) return { kind: "unavailable", reason: "contract-mismatch" };
      files[file] = readFileSync(url, "utf8");
    }
  } catch { return { kind: "unavailable", reason: "adapter-unavailable" }; }
  return verifySharedFlowSources(files);
}

/** Source-level seam for bounded mutation tests; never evaluates JS. */
export function verifySharedFlowSources(files: Record<string, string>): ContractResult {
  try {
    for (const [file, sources] of Object.entries(IMPORTS)) {
      const tree = parseModule(files[file]!);
      verifyModuleBoundary(tree, sources, file === "host.mjs" ? ["mcp"] : file === "config.mjs" ? ["readManifestVersion"] : []);
      requireExports(tree, EXPORTS[file]!);
    }
    verifyStageContract(files["shared/flow/index.mjs"]!, files["host.mjs"]!);
    verifyHelperContract(files);
    verifyProfileContract(files);
    verifyWiringContract(files["index.mjs"]!, files["host.mjs"]!, files["decode.mjs"]!);
    return { kind: "compatible", contract: "shared-flow-read-v1" };
  } catch { return { kind: "unavailable", reason: "contract-mismatch" }; }
}
