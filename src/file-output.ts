import { randomUUID } from "node:crypto";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Inspect a destination without following symlinks, treating only a missing entry as absent.
 */
export async function existingPath(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/**
 * File scanners can briefly lock a freshly written report on Windows.
 */
async function replace(temporary: string, destination: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(temporary, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["EPERM", "EBUSY", "EACCES"].includes(code ?? "") || attempt >= 8) throw error;
      await new Promise((done) => setTimeout(done, attempt * 250));
    }
  }
}

/**
 * Publish complete UTF-8 output at an already validated path.
 */
export async function writeAtomicFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await replace(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
