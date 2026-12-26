import { readFileSync, statSync } from "node:fs";
import { parse } from "acorn";
import type { ActivityCapabilities } from "./activity-types.js";

export type ContractResult =
  | { kind: "compatible"; contract: "shared-flow-read-v1" }
  | { kind: "unavailable"; reason: "contract-mismatch" | "adapter-unavailable" };

const ENTRY = "index.mjs";
const HOST = "host.mjs";
const FLOW = "shared/flow/index.mjs";

/** The official modules the per-session switch actually depends on: the entry
 * that routes every host event into the flow, the host object that answers
 * `read`, and the flow that consumes `read.skip` before it dispatches a stage.
 * Everything else in the package is deliberately outside this seam, so an
 * upstream upgrade that only touches unrelated files no longer takes the
 * switch down. The entry is included because an entry that stops calling
 * `runStage` would leave the switch reported as available while it no longer
 * gates anything. */
export const FLOW_CONTRACT_FILES = Object.freeze([ENTRY, HOST, FLOW]);

/** Stages that do work after `host.read()`. `toolCall` runs before the read and
 * is not part of the skip join. */
const WORK_STAGES = new Set(["sessionStart", "promptSubmit", "sessionCompacted", "capture"]);

/** Stage implementations the entry must not call around the skip join. */
const STAGE_MODULES = new Set([
  "./shared/flow/start.mjs",
  "./shared/flow/prompt.mjs",
  "./shared/flow/capture.mjs",
  "./shared/flow/tool.mjs",
]);

type Ast = { type: string; [key: string]: any };

function parseModule(source: string): Ast {
  if (source.length > 1_000_000) throw new Error("contract source budget");
  const tree = parse(source, { ecmaVersion: "latest", sourceType: "module" }) as unknown as Ast;
  let nodes = 0;
  walk(tree, () => { if (++nodes > 100_000) throw new Error("contract node budget"); }, []);
  return tree;
}

function walk(node: Ast, visit: (node: Ast, parents: readonly Ast[]) => void, parents: Ast[]): void {
  if (parents.length > 128) throw new Error("contract depth budget");
  visit(node, parents);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (child?.type) walk(child, visit, [...parents, node]);
    } else if (value?.type) walk(value, visit, [...parents, node]);
  }
}

function moduleDeclaration(tree: Ast, name: string): Ast {
  const matches: Ast[] = [];
  for (const item of tree.body) {
    const node = item.declaration ?? item;
    if (node.type === "FunctionDeclaration" && node.id?.name === name) matches.push(node);
    if (node.type === "VariableDeclaration") {
      for (const value of node.declarations) if (value.id?.name === name) matches.push(value.init);
    }
  }
  if (matches.length !== 1 || !matches[0]) throw new Error("contract declaration");
  return matches[0];
}

function isFunction(node: Ast | undefined): boolean {
  return node?.type === "FunctionDeclaration" || node?.type === "FunctionExpression" || node?.type === "ArrowFunctionExpression";
}

/** The entry must still route host events through `runStage` and must not
 * bypass the skip join by importing a stage implementation or calling a stage
 * function itself. A renamed direct call is still caught through its import. */
function verifyEntry(source: string | undefined): void {
  if (source === undefined) throw new Error("contract entry module");
  const tree = parseModule(source);
  let runStageLocal: string | undefined;
  for (const item of tree.body) {
    if (item.type !== "ImportDeclaration") continue;
    const from = item.source?.value;
    if (STAGE_MODULES.has(from)) throw new Error("contract entry stage import");
    if (from !== "./shared/flow/index.mjs") continue;
    for (const specifier of item.specifiers ?? []) {
      // A namespace/default binding can reach any flow export; only the named
      // `runStage` import is the audited wiring.
      if (specifier.type !== "ImportSpecifier") throw new Error("contract entry flow namespace");
      const imported = specifier.imported?.name ?? specifier.imported?.value;
      if (imported === "runStage" && typeof specifier.local?.name === "string") runStageLocal = specifier.local.name;
    }
  }
  if (runStageLocal === undefined) throw new Error("contract entry runStage import");
  let callsRunStage = false;
  walk(tree, (node) => {
    if (node.type === "ImportExpression") {
      if (STAGE_MODULES.has(node.source?.value)) throw new Error("contract entry stage import");
    } else if (node.type === "CallExpression" && node.callee?.type === "Identifier") {
      if (node.callee.name === runStageLocal) callsRunStage = true;
      if (WORK_STAGES.has(node.callee.name)) throw new Error("contract entry direct stage");
    }
  }, []);
  if (!callsRunStage) throw new Error("contract entry runStage call");
}

function isHostReadCall(node: Ast): boolean {
  return node.type === "CallExpression" && node.callee?.type === "MemberExpression" && !node.callee.computed
    && node.callee.object?.type === "Identifier" && node.callee.object.name === "host"
    && node.callee.property?.type === "Identifier" && node.callee.property.name === "read";
}

function containsHostReadCall(node: Ast | undefined): boolean {
  if (!node) return false;
  let found = false;
  walk(node, (item) => { if (!found && isHostReadCall(item)) found = true; }, []);
  return found;
}

/** `skip` on the object returned by `host.read(...)`. */
function isSkipMember(node: Ast, readName: string): boolean {
  return node.type === "MemberExpression" && !node.computed
    && node.object?.type === "Identifier" && node.object.name === readName
    && node.property?.type === "Identifier" && node.property.name === "skip";
}

/** The guard test must be the skip value itself. A negated or conjunctive
 * test would let a work stage run while skip is truthy, which the structural
 * check cannot detect by reachability alone. */
function isSkipTest(node: Ast, readName: string, skipNames: ReadonlySet<string>): boolean {
  if (node.type === "Identifier") return skipNames.has(node.name);
  return isSkipMember(node, readName);
}

/** The skip value must be `read.skip` itself, the left-most operand of an OR
 * chain, so a non-skip condition cannot choose the skip branch. */
function isSkipDerivation(node: Ast, readName: string): boolean {
  let current = node;
  while (current.type === "LogicalExpression" && current.operator === "||") current = current.left;
  return isSkipMember(current, readName);
}

/** The host module must default-export an object with a `read` function. That
 * function is the only official surface the manager wraps. */
function verifyHost(source: string | undefined): void {
  if (source === undefined) throw new Error("contract host module");
  const tree = parseModule(source);
  const exports = tree.body.filter((item: Ast) => item.type === "ExportDefaultDeclaration");
  if (exports.length !== 1) throw new Error("contract default export");
  let value = exports[0]!.declaration;
  if (value.type === "Identifier") value = moduleDeclaration(tree, value.name);
  if (value?.type !== "ObjectExpression") throw new Error("contract host object");
  const reads = value.properties.filter((item: Ast) => item.type === "Property" && !item.computed
    && item.kind === "init" && (item.key?.name ?? item.key?.value) === "read");
  if (reads.length !== 1 || !isFunction(reads[0]!.value)) throw new Error("contract host read");
}

/** The flow must call `host.read(...)` synchronously, derive a skip decision
 * from that call's `read.skip`, and dispatch every work stage only in the
 * branch where skip is falsy. A dead `read.skip` read, or a stage call moved
 * outside the guard, fails closed. */
function verifyFlow(source: string | undefined): void {
  if (source === undefined) throw new Error("contract flow module");
  const tree = parseModule(source);
  const run = moduleDeclaration(tree, "runStage");
  if (!isFunction(run) || run.body?.type !== "BlockStatement") throw new Error("contract runStage");
  let readName: string | undefined;
  walk(run, (node) => {
    if (readName || node.type !== "VariableDeclarator" || node.id?.type !== "Identifier") return;
    if (containsHostReadCall(node.init)) readName = node.id.name;
  }, []);
  if (!readName) throw new Error("contract flow read call");

  const skipNames = new Set<string>();
  walk(run, (node) => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && isSkipDerivation(node.init, readName!)) {
      skipNames.add(node.id.name);
    }
  }, []);

  const guards: { node: Ast; parents: readonly Ast[] }[] = [];
  walk(run, (node, parents) => {
    if (node.type === "IfStatement" && node.alternate && isSkipTest(node.test, readName!, skipNames)) {
      guards.push({ node, parents });
    }
  }, []);

  const stages: { node: Ast; parents: readonly Ast[] }[] = [];
  walk(run, (node, parents) => {
    if (node.type === "CallExpression" && node.callee?.type === "Identifier" && WORK_STAGES.has(node.callee.name)) {
      stages.push({ node, parents });
    }
  }, []);
  if (stages.length === 0) throw new Error("contract flow stages");
  for (const stage of stages) {
    const guarded = guards.some((guard) => {
      const index = stage.parents.indexOf(guard.node);
      return index >= 0 && stage.parents[index + 1] === guard.node.alternate;
    });
    if (!guarded) throw new Error("contract flow skip guard");
  }
}

const PROMPT = "shared/flow/prompt.mjs";
const CAPTURE = "shared/flow/capture.mjs";
const COMMIT = "shared/flow/commit.mjs";

/** Files read by the non-blocking work-proof capability probe. Deliberately
 * separate from FLOW_CONTRACT_FILES: a missing recall observation point must
 * only hide recall statistics, never take the session gate down with it. */
export const WORK_PROOF_CONTRACT_FILES = Object.freeze([FLOW, PROMPT, CAPTURE, COMMIT]);

function callsHostObserve(run: Ast): boolean {
  const hostName = run.params?.[0]?.type === "Identifier" ? run.params[0].name as string : undefined;
  if (hostName === undefined) return false;
  let found = false;
  walk(run, (node) => {
    if (node.type === "CallExpression" && node.callee?.type === "MemberExpression" && !node.callee.computed
      && node.callee.object?.type === "Identifier" && node.callee.object.name === hostName
      && node.callee.property?.type === "Identifier" && node.callee.property.name === "observe"
      && node.arguments?.length >= 2
      && node.arguments[0]?.type === "Identifier" && node.arguments[0].name === "ctx"
      && node.arguments[1]?.type === "MemberExpression" && !node.arguments[1].computed
      && node.arguments[1].object?.type === "Identifier" && node.arguments[1].object.name === "ctx"
      && node.arguments[1].property?.name === "outcome") found = true;
  }, []);
  if (!found) return false;
  let bound = false;
  walk(run, (node) => {
    if (node.type !== "VariableDeclarator" || node.id?.type !== "Identifier" || node.id.name !== "ctx"
      || node.init?.type !== "ObjectExpression") return;
    const keys = new Set((node.init.properties ?? []).map((property: Ast) =>
      property.key?.name ?? property.key?.value));
    if (keys.has("outcome") && keys.has("stage") && keys.has("nativeSessionId")) bound = true;
  }, []);
  return bound;
}

function member(node: Ast | undefined, key: string): Ast | undefined {
  return node?.type === "MemberExpression" && !node.computed && node.property?.name === key ? node.object : undefined;
}

function identifier(node: Ast | undefined, name: string): boolean {
  return node?.type === "Identifier" && node.name === name;
}

function hasOutcome(fn: Ast, ctxName: string, field: string, accept: (value: Ast, parents: readonly Ast[]) => boolean): boolean {
  let found = false;
  walk(fn, (node, parents) => {
    if (node.type === "AssignmentExpression" && node.operator === "=" && identifier(member(member(node.left, field), "outcome"), ctxName)
      && accept(node.right, parents)) found = true;
  }, []);
  return found;
}

function declaration(source: string | undefined, name: string): Ast | undefined {
  if (source === undefined) return undefined;
  try { return moduleDeclaration(parseModule(source), name); } catch { return undefined; }
}

export function verifyWorkProofSources(files: Record<string, string | undefined>): ActivityCapabilities {
  const capabilities = { capture: false, recall: false, commit: false, skip: false };
  const run = declaration(files[FLOW], "runStage");
  if (!run || !isFunction(run) || !callsHostObserve(run)) return capabilities;
  capabilities.skip = hasOutcome(run, "ctx", "skip", value => identifier(value, "skip"));
  const prompt = declaration(files[PROMPT], "promptSubmit");
  capabilities.recall = !!prompt && hasOutcome(prompt, prompt.params?.[0]?.name, "recall", value => value.type === "ObjectExpression" &&
    value.properties.some((property: Ast) => property.type === "SpreadElement")) &&
    hasOutcome(run, "ctx", "context", value => identifier(member(value, "context"), "output"));
  const capture = declaration(files[CAPTURE], "captureTurns");
  capabilities.capture = !!capture && hasOutcome(capture, capture.params?.[0]?.name, "capture", value => {
    if (value.type !== "ObjectExpression") return false;
    const field = (name: string) => value.properties.find((property: Ast) => !property.computed && property.key?.name === name)?.value;
    return identifier(field("sent"), "sent") && identifier(member(field("queued"), "queued"), "result");
  });
  const commit = declaration(files[COMMIT], "commitWhenDue");
  capabilities.commit = !!commit && hasOutcome(commit, commit.params?.[0]?.name, "committed", (value, parents) => {
    const guard = parents.at(-2);
    return value.type === "Literal" && value.value === true && guard?.type === "IfStatement" && guard.consequent === parents.at(-1)
      && identifier(member(guard.test, "ok"), "committed");
  });
  return capabilities;
}

/** Bounded file read for `verifyWorkProofSources`; never evaluates JS. */
export function verifyWorkProofContract(entry: string): ActivityCapabilities {
  const files: Record<string, string | undefined> = {};
  for (const file of WORK_PROOF_CONTRACT_FILES) {
    try {
      const url = new URL(file, entry);
      const bytes = statSync(url).size;
      if (bytes <= 1_000_000) files[file] = readFileSync(url, "utf8");
    } catch { /* Independent optional data source. */ }
  }
  return verifyWorkProofSources(files);
}

/** Nonexecuting package verification; no official import happens on failure. */
export function verifySharedFlowContract(entry: string): ContractResult {
  const files: Record<string, string> = {};
  try {
    const actual = new URL(entry);
    // The module that will be imported must be the module we inspect. A
    // neighbouring index cannot certify an exports target named alternate.mjs.
    if (actual.protocol !== "file:" || actual.href !== new URL("index.mjs", actual).href) {
      return { kind: "unavailable", reason: "contract-mismatch" };
    }
    let size = 0;
    for (const file of FLOW_CONTRACT_FILES) {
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
    verifyEntry(files[ENTRY]);
    verifyHost(files[HOST]);
    verifyFlow(files[FLOW]);
    return { kind: "compatible", contract: "shared-flow-read-v1" };
  } catch {
    return { kind: "unavailable", reason: "contract-mismatch" };
  }
}
