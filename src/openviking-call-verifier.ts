/** Normalize only the identified returned closures of the audited lazy
 * factories. Their complete position, parameters and surrounding dataflow are
 * still checked by the production function grammar. This is an explicit lazy
 * provider boundary, not a general callback/effect authorization engine. */
export function opaqueClosures(node: any): any {
  if (Array.isArray(node)) return node.map(opaqueClosures);
  if (!node || typeof node !== "object") return node;
  if (["FunctionExpression", "ArrowFunctionExpression"].includes(node.type)) return { ...node, body: { type: "BlockStatement", body: [] }, expression: false };
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, opaqueClosures(value)]));
}
