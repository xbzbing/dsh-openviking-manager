import { join } from "node:path";

/** Route construction must not discover the operator's ov.conf, home state or
 * cwd. Explicit per-test knob overrides are merged after these isolated paths. */
export function managerFixtureOptions(directory, options = {}) {
  const { env = {}, ...rest } = options;
  const ovcliPath = rest.ovcliPath ?? join(directory, "ovcli.conf");
  const ovconfPath = rest.ovconfPath ?? join(directory, "ov.conf");
  return {
    preferencesPath: join(directory, "preferences.json"), ...rest, ovcliPath, ovconfPath,
    env: {
      HOME: directory, USERPROFILE: directory, DSH_HOME: join(directory, "dsh"),
      OPENVIKING_HOME: join(directory, "home"),
      OPENVIKING_STATE_DIR: join(directory, "state"),
      OPENVIKING_HOOK_STATE_DIR: join(directory, "hooks"),
      OPENVIKING_PENDING_DIR: join(directory, "pending"),
      OPENVIKING_DEBUG_LOG: join(directory, "debug.log"),
      OPENVIKING_CLI_CONFIG_FILE: ovcliPath, OPENVIKING_CONFIG_FILE: ovconfPath,
      ...env,
    },
  };
}

/** Preserve explicit /first, /second and repository queries used to verify
 * workspace transitions; only default requests receive the fixture cwd. */
export function bindFixtureCwd(req, url, directory) {
  if (!url.searchParams.has("cwd")) url.searchParams.set("cwd", directory);
  req.url = `${url.pathname}${url.search}`;
}
