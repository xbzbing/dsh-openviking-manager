#!/usr/bin/env node
import { build } from "esbuild";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(join(root, "lib"), { recursive: true });

const result = await build({
  entryPoints: [join(root, "src", "client", "index.tsx")],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: ["es2022"],
  // React and ReactDOM stay external: the shell provides both, and bundling
  // second copies would drift from the host's own version. The client bundle
  // loads no Harness Client package.
  external: ["react", "react/jsx-runtime", "react-dom"],
  jsx: "automatic",
  write: false,
  logLevel: "info",
});

const body = result.outputFiles[0].text.trim();
const wrapped = `window.__ModuleLoader__.load({
  id: "dsh-openviking-manager",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
${body}
    return module.exports;
  }
});
`;
writeFileSync(join(root, "lib", "client.js"), wrapped);

await build({
  entryPoints: [join(root, "src", "client", "standalone.tsx")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  jsx: "automatic",
  outfile: join(root, "lib", "standalone.js"),
  logLevel: "info",
});
console.log("build-client: wrote DSH loader module and standalone browser fixture");
