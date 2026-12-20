import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";

/** Publish a whole asset for concurrent dev builds, package builds and type checks. */
export async function writeNativeAsset(destination, content) {
  const bytes = Buffer.from(content);
  const existing = await readFile(destination).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (existing?.equals(bytes)) return;

  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bytes);
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}
