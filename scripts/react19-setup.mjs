import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { root, dependencyDirectory, assertReact19Dependencies } from "./react19-runtime.mjs";

// Keep the old-host development graph intact. The locked React19 test graph is
// installed only under the ignored local repro directory, never root or lib/.
// npm ci removes node_modules: reject symlinks before any writes or installs,
// including symlinks at an intermediate ignored-directory component.
function existingStat(path) {
  try { return lstatSync(path); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}
let directory = realpathSync(root);
for (const part of relative(root, dependencyDirectory).split(sep)) {
  directory = join(directory, part);
  if (existsSync(directory)) {
    const stat = lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Unsafe React19 fixture directory: ${directory}`);
  } else mkdirSync(directory);
}
for (const file of ["package.json", "package-lock.json", "node_modules"]) {
  const path = join(directory, file);
  if (existingStat(path)?.isSymbolicLink()) throw new Error(`Unsafe React19 fixture symlink: ${path}`);
}
const existingManifest = join(directory, "package.json");
if (existsSync(existingManifest)) {
  if (JSON.parse(readFileSync(existingManifest, "utf8")).name !== "dsh-openviking-manager-react19-test-deps") {
    throw new Error("Refusing to overwrite an unowned React19 fixture package");
  }
} else if (existsSync(join(directory, "package-lock.json")) || existsSync(join(directory, "node_modules"))) {
  throw new Error("Refusing to install over an unowned React19 fixture directory");
}
for (const file of ["package.json", "package-lock.json"]) {
  copyFileSync(join(root, "test/fixtures/react19-deps", file), join(dependencyDirectory, file));
}
// npm_execpath can name a native pnpm executable when called from the harness;
// it is neither guaranteed to be JavaScript nor to be npm. This lock is npm's.
function runNpm(args) {
  const result = spawnSync("npm", args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
runNpm(["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", dependencyDirectory]);
assertReact19Dependencies();
// Root npm audit cannot see this independent lock. Audit every nested package
// explicitly; advisory findings and registry failures must both fail the gate.
runNpm(["audit", "--prefix", dependencyDirectory]);
