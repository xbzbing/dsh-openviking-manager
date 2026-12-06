import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const tails = new Map<string, Promise<void>>();

/** Process-local boundary for cooperating manager writers, including reload.
 * The caller owns this boundary; write helpers must not acquire it again. */
export async function withConfigMutation<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const key = resolve(path);
  const previous = tails.get(key) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(() => {}, () => {});
  tails.set(key, tail);
  try {
    return await result;
  } finally {
    // A newer waiter owns the map entry until its own operation settles.
    if (tails.get(key) === tail) tails.delete(key);
  }
}

/** Internal snapshot: never include its text in an HTTP response. */
export async function readConfigSnapshot(path: string): Promise<{ text: string | null; revision: string }> {
  let text: string | null;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    text = null;
  }
  const revision = createHash("sha256")
    .update(text === null ? "missing\0" : `present\0${text}`)
    .digest("hex");
  return { text, revision };
}

export async function readConfigRevision(path: string): Promise<string> {
  return (await readConfigSnapshot(path)).revision;
}
