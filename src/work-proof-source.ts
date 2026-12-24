import { createHash } from "node:crypto";

/** Identity of the OpenViking data source, not of a credential. A key rotation
 * keeps the same source; changing the endpoint, account or user does not.
 * The digest is one-way so the local ledger never stores URLs or identities. */
export function workProofSourceId(
  endpoint: unknown,
  account: unknown,
  user: unknown,
): string | undefined {
  if (typeof endpoint !== "string" || endpoint.trim() === "") return undefined;
  if (typeof account !== "string" || typeof user !== "string") return undefined;
  let canonical = endpoint.trim();
  try {
    canonical = new URL(canonical).toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
  return createHash("sha256")
    .update(JSON.stringify(["ovm-work-proof-source-v1", canonical, account, user]))
    .digest("hex");
}

/** Source identity from the official flow's resolved config (the config that
 * actually issued this event), never from a second file read. */
export function workProofSourceIdOfFlowContext(ctx: unknown): string | undefined {
  if (typeof ctx !== "object" || ctx === null) return undefined;
  const cfg = (ctx as { cfg?: unknown }).cfg;
  if (typeof cfg !== "object" || cfg === null) return undefined;
  const record = cfg as Record<string, unknown>;
  return workProofSourceId(
    record.baseUrl ?? record.endpoint,
    record.account ?? record.accountId,
    record.user ?? record.userId,
  );
}

export function workProofSourceIdOfConnection(connection: {
  url: string;
  account: string;
  user: string;
}): string {
  return workProofSourceId(connection.url, connection.account, connection.user)
    ?? createHash("sha256").update(JSON.stringify(["ovm-work-proof-source-v1", connection.url, "", ""])).digest("hex");
}
