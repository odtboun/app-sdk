import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { HarnessError } from "../errors.ts";
import type { BlobStore } from "../types.ts";

/**
 * Where attachment bytes live.
 *
 * The harness never invents storage: a library that writes megabytes to a
 * directory nobody chose is a library that surprises its host. Two implementations
 * are here because they cover both callers — a test or a single process wants the
 * memory one, a CLI or a long-lived backend wants the directory one.
 */

export interface MemoryBlobStore extends BlobStore {
  /** Ids currently held, sorted: handy for assertions and debugging. */
  keys(): string[];
}

export function memoryBlobStore(initial: Record<string, Uint8Array> = {}): MemoryBlobStore {
  const blobs = new Map<string, Uint8Array>(Object.entries(initial));
  return {
    get(id) {
      return blobs.get(id);
    },
    put(id, data) {
      blobs.set(id, data);
    },
    keys() {
      return [...blobs.keys()].sort();
    },
  };
}

export interface DirectoryBlobStore extends BlobStore {
  /** The file an id maps to. Exposed so a caller can stream it or delete it. */
  pathFor(id: string): string;
}

/**
 * One file per id, in a directory the caller names. Ids are percent-encoded so a
 * `sha256:…` or `att:…` key cannot escape the directory or collide on case.
 */
export function directoryBlobStore(dir: string): DirectoryBlobStore {
  const pathFor = (id: string): string => join(dir, `${encodeURIComponent(id)}.bin`);
  return {
    pathFor,
    async get(id) {
      try {
        return await readFile(pathFor(id));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw new HarnessError("store_error", `blob ${id}: ${(e as Error).message}`, { id }, { cause: e });
      }
    },
    async put(id, data) {
      await mkdir(dir, { recursive: true });
      await writeFile(pathFor(id), data);
    },
  };
}
