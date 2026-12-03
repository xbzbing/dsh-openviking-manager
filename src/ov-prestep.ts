/** Identifies messages the official OpenViking memory plugin injects through
 * the `agent/pre-step` waterfall. Mirrors `OPENVIKING_PLUGIN_SOURCE` and the
 * producer-owned source kind in @openviking/dsh-memory-plugin. Legacy
 * sessions still carry kind="plugin" plus the plugin name. */

export const OPENVIKING_PLUGIN_SOURCE = "openviking-memory";

export interface MaybeSourcedMessage {
  source?: { kind?: string; plugin?: string } | undefined;
}

export function isOpenVikingInjectedMessage(message: MaybeSourcedMessage): boolean {
  const source = message?.source;
  return source?.kind === `plugin:${OPENVIKING_PLUGIN_SOURCE}`
    || (source?.kind === "plugin" && source.plugin === OPENVIKING_PLUGIN_SOURCE);
}

export function stripOpenVikingInjectedMessages<T extends MaybeSourcedMessage>(
  messages: readonly T[],
): T[] {
  return messages.filter((message) => !isOpenVikingInjectedMessage(message));
}
