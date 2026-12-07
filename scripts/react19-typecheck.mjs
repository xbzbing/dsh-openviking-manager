import ts from "typescript";
import { join } from "node:path";
import { root, modules, assertReact19Dependencies } from "./react19-runtime.mjs";

assertReact19Dependencies();
const configPath = join(root, "tsconfig.client.json");
const loaded = ts.readConfigFile(configPath, ts.sys.readFile);
if (loaded.error) throw new Error(ts.flattenDiagnosticMessageText(loaded.error.messageText, "\n"));
const parsed = ts.parseJsonConfigFileContent({
  ...loaded.config,
  compilerOptions: {
    ...loaded.config.compilerOptions,
    noEmit: true,
    emitDeclarationOnly: false,
    paths: {
      react: [join(modules, "@types/react/index.d.ts")],
      "react/*": [join(modules, "@types/react/*")],
      "react-dom": [join(modules, "@types/react-dom/index.d.ts")],
      "react-dom/*": [join(modules, "@types/react-dom/*")],
    },
  },
}, ts.sys, root);
const program = ts.createProgram(parsed.fileNames, parsed.options);
const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
if (diagnostics.length) {
  process.stderr.write(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: path => path,
    getCurrentDirectory: () => root,
    getNewLine: () => "\n",
  }));
  process.exitCode = 1;
} else {
  console.log("React19 types: all client sources pass with @types/react 19.3.3 (no output written)");
}
