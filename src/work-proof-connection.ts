import type { OpenVikingConnection } from "./openviking-client.js";

function connectionOf(cfg: unknown): OpenVikingConnection | undefined {
  if (typeof cfg !== "object" || cfg === null) return undefined;
  const value = cfg as Record<string, unknown>;
  const url = value.baseUrl ?? value.endpoint;
  const apiKey = value.apiKey;
  const account = value.account ?? value.accountId ?? "";
  const user = value.user ?? value.userId ?? "";
  if (typeof url !== "string" || url.trim() === "" || typeof apiKey !== "string"
    || typeof account !== "string" || typeof user !== "string") return undefined;
  return { url, apiKey, account, user };
}

let officialConfigModule: { href: string; promise: Promise<unknown> } | undefined;

async function officialConfig(entry: string): Promise<unknown> {
  if (officialConfigModule?.href !== entry) {
    const href = new URL("./config.mjs", entry).href;
    const promise = import(href);
    const cached = { href: entry, promise };
    officialConfigModule = cached;
    promise.catch(() => {
      if (officialConfigModule === cached) officialConfigModule = undefined;
    });
  }
  return officialConfigModule.promise;
}

/** Resolve the connection with the official plugin's own config resolver when
 * no flow event has supplied its live config yet. This is read-only and fails
 * soft so an upstream internal layout change cannot take down the report. */
export async function resolveWorkProofOfficialConnection(
  officialEntry: string,
  input: Record<string, unknown>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OpenVikingConnection | null | undefined> {
  try {
    const module = await officialConfig(officialEntry) as {
      resolveConfig?: (input?: Record<string, unknown>, environment?: NodeJS.ProcessEnv, directory?: string) => unknown;
    };
    if (typeof module.resolveConfig !== "function") return undefined;
    const config = module.resolveConfig(input, env, cwd);
    const connection = connectionOf(config);
    if (connection === undefined) return undefined;
    const record = config as Record<string, unknown>;
    const explicitInput = ["endpoint", "apiKey", "account", "user"]
      .some((key) => typeof input[key] === "string" && (input[key] as string).trim() !== "");
    const explicitEnv = ["OPENVIKING_URL", "OPENVIKING_BASE_URL", "OPENVIKING_API_KEY", "OPENVIKING_BEARER_TOKEN", "OPENVIKING_ACCOUNT", "OPENVIKING_USER"]
      .some((key) => typeof env[key] === "string" && env[key]!.trim() !== "");
    const explicitConfig = Boolean(record.cliPath || record.ovPath || record.hasApiKey
      || (typeof record.apiKeySource === "string" && record.apiKeySource !== "" && record.apiKeySource !== "none"));
    // The official resolver returns a usable default URL even when no source
    // is configured. Keep the manager's not-configured state unless some
    // explicit host/env/file connection exists.
    return explicitInput || explicitEnv || explicitConfig ? connection : null;
  } catch {
    return undefined;
  }
}

/** Server-only config resolution may be retried when a first import failed. */
export function resetWorkProofOfficialConnectionCache(): void {
  officialConfigModule = undefined;
}
