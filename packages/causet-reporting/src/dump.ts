// The file dump: records as JSON lines, rotated by size, written through a
// small file-system interface so the same dump runs on Node's files, on an
// in-memory store in a browser, or on anything else that can append.

import type { DumpConfig } from "./config.ts";
import { type ReportRecord, recordToJson } from "./report.ts";
import { utf8Length } from "./utf8.ts";

/**
 * What the dump needs of a file system. Every call is synchronous, so a
 * line is written whole: JavaScript runs one thread, and nothing else runs
 * between the rotation check and the write. A call that fails throws.
 */
export interface FileSystem {
  /** Creates the directory and its parents, if missing. */
  mkdirp(dir: string): void;
  /** The file's size in bytes; 0 when it does not exist. */
  size(path: string): number;
  /** Whether a file exists at `path`. */
  exists(path: string): boolean;
  /** Moves the file at `from` to `to`. */
  rename(from: string, to: string): void;
  /** Appends `data`, encoded as UTF-8, creating the file if missing. */
  append(path: string, data: string): void;
  /** The path of `name` in `dir`. */
  join(dir: string, name: string): string;
}

// What the dump calls of a file system, refused when it returns a promise:
// the write would land later, perhaps out of order, and its failure would
// reach no caller. The promise is observed before the refusal is thrown,
// so its rejection never ends the process.
function synchronous(result: unknown, call: string): void {
  if (
    result !== undefined &&
    result !== null &&
    typeof (result as { then?: unknown }).then === "function"
  ) {
    try {
      (result as PromiseLike<unknown>).then(undefined, () => {});
    } catch {
      // A `then` that throws has nothing left to reject later.
    }
    throw new Error(
      `causet-reporting: the file system's ${call} returned a promise; every call must be synchronous`,
    );
  }
}

/**
 * A file system held in memory, with `/`-separated paths: for a browser,
 * where there are no files, and for tests.
 */
export class MemoryFileSystem implements FileSystem {
  /** Every file, by path. */
  readonly files = new Map<string, string>();
  /** Every directory made. */
  readonly dirs = new Set<string>();

  mkdirp(dir: string): void {
    let path = "";
    for (const part of dir.split("/")) {
      path = path === "" ? part : `${path}/${part}`;
      if (path !== "") this.dirs.add(path);
    }
  }

  size(path: string): number {
    const contents = this.files.get(path);
    return contents === undefined ? 0 : utf8Length(contents);
  }

  exists(path: string): boolean {
    return this.files.has(path);
  }

  rename(from: string, to: string): void {
    const contents = this.files.get(from);
    if (contents === undefined) throw new Error(`MemoryFileSystem.rename: no file ${from}`);
    this.files.delete(from);
    this.files.set(to, contents);
  }

  append(path: string, data: string): void {
    this.files.set(path, (this.files.get(path) ?? "") + data);
  }

  join(dir: string, name: string): string {
    return dir.endsWith("/") ? dir + name : `${dir}/${name}`;
  }
}

/**
 * Records as JSON lines, appended to `<dir>/<filename>`, which is rotated
 * by size. Nothing is written while the dump is disabled or `dir` is empty.
 */
export class FileDump {
  private readonly config: DumpConfig;
  private readonly fs: FileSystem;
  private rotations = 0;

  /** A dump configured by `config`; the directory is made on the first write. */
  constructor(config: DumpConfig, fs: FileSystem) {
    this.config = config;
    this.fs = fs;
  }

  /**
   * Appends `record` as one JSON line, first rotating the file if it has
   * reached `maxFileSizeBytes` (a rotated file gets `-<timestamp_ms>`
   * before its extension). Throws what the file system throws.
   */
  dump(record: ReportRecord): void {
    const { enabled, dir, filename } = this.config;
    if (!enabled || dir === "") return;
    const line = `${recordToJson(record)}\n`;
    synchronous(this.fs.mkdirp(dir), "mkdirp");
    const path = this.fs.join(dir, filename);
    this.maybeRotate(path, record.timestampMs);
    synchronous(this.fs.append(path, line), "append");
  }

  private maybeRotate(path: string, timestampMs: number): void {
    const limit = this.config.maxFileSizeBytes;
    if (limit > 0 && this.fs.size(path) >= limit) {
      const rotated = this.rotatedPath(timestampMs);
      if (rotated !== path) synchronous(this.fs.rename(path, rotated), "rename");
    }
  }

  private rotatedPath(timestampMs: number): string {
    const { dir, filename } = this.config;
    const dot = filename.lastIndexOf(".");
    const stem = dot < 0 ? filename : filename.slice(0, dot);
    const ext = dot < 0 ? "jsonl" : filename.slice(dot + 1);
    let counter = this.rotations++;
    for (let tries = 0; tries < 1024; tries++, counter++) {
      const suffix = counter === 0 ? `${timestampMs}` : `${timestampMs}-${counter}`;
      const path = this.fs.join(dir, `${stem}-${suffix}.${ext}`);
      if (!this.fs.exists(path)) return path;
    }
    const nanos = BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e3)) * 1000n;
    return this.fs.join(dir, `${stem}-${timestampMs}-${nanos}.${ext}`);
  }
}
