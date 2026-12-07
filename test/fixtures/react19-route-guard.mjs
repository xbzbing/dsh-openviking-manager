import fs from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { resolve, sep } from "node:path";

/** Test-process guard, not a production sandbox. Code may be read from the
 * checkout, but every route write must stay inside its owned fixture directory.
 * Rejected calls are recorded even when an official best-effort helper catches
 * the exception, so a success-shaped HTTP response cannot hide the violation. */
export function installRouteFileGuard(directory, root) {
  const writes = [], violations = [];
  const codeRoots = [resolve(root, "lib"), resolve(root, "node_modules")];
  const manifest = resolve(root, "package.json");
  const actualHome = resolve(homedir());
  const inside = (path, parent) => path === parent || path.startsWith(parent + sep);
  function check(raw, operation, writing) {
    if (typeof raw === "number") throw new Error("Untracked file descriptor in route fixture");
    const path = resolve(raw instanceof URL ? fileURLToPath(raw) : String(raw));
    const metadata = /^(?:realpath|stat|lstat|access|exists)/.test(operation);
    const allowed = inside(path, directory) || (!writing && (path === manifest || codeRoots.some(parent => inside(path, parent)) || (metadata && path === actualHome)));
    if (!allowed) {
      violations.push({ operation, path });
      const error = new Error(`React19 route fixture rejected ${operation} outside its file allowlist`);
      error.code = "REACT19_FIXTURE_FILE_ESCAPE";
      throw error;
    }
    if (writing) writes.push({ operation, path });
  }
  const mutators = ["appendFile", "writeFile", "mkdir", "rename", "copyFile", "cp", "rm", "rmdir", "unlink", "truncate", "chmod", "chown", "utimes", "symlink", "link"];
  const readers = ["readFile", "readdir", "stat", "lstat", "realpath", "access", "exists"];
  for (const name of [...mutators, ...readers]) {
    for (const [object, method] of [[fs, name], [fs, name + "Sync"], [promises, name]]) {
      if (typeof object[method] !== "function") continue;
      const original = object[method];
      const writing = mutators.includes(name);
      object[method] = function (...args) {
        check(args[0], method, writing);
        if (["rename", "copyFile", "cp", "symlink", "link"].includes(name)) check(args[1], method, writing);
        return original.apply(this, args);
      };
    }
  }
  for (const [object, method] of [[fs, "open"], [fs, "openSync"], [promises, "open"]]) {
    const original = object[method];
    object[method] = function (...args) {
      const flags = args[1] ?? "r";
      const writing = typeof flags === "number" ? Boolean(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) : /[wa+]/.test(flags);
      check(args[0], method, writing);
      return original.apply(this, args);
    };
  }
  syncBuiltinESMExports();
  return { writes, violations };
}
