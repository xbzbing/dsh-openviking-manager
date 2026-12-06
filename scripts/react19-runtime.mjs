import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const dependencyDirectory = join(root, "docs/local/review-repros/react19");
export const modules = join(dependencyDirectory, "node_modules");

export function assertReact19Dependencies() {
  for (const [name, version] of Object.entries({ react: "19.3.1", "react-dom": "19.3.1", "@types/react": "19.3.3", "@types/react-dom": "19.3.0" })) {
    const actual = JSON.parse(readFileSync(join(modules, name, "package.json"), "utf8")).version;
    if (actual !== version) throw new Error(`React19 fixture requires ${name}@${version}, found ${actual}; run npm run test:react19`);
  }
}

// Exact package aliases also cover subpaths (jsx-runtime and react-dom/client).
// Every import, including ReactDOM's internal React import, gets the same copy.
export const runtimeAliases = {
  react: join(modules, "react"),
  "react-dom": join(modules, "react-dom"),
  "@deepseek-ai/dsh-client-ui-primitives": join(root, "src/client/primitives.shim.tsx"),
};
