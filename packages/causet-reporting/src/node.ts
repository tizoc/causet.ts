// The file dump's file system on Node: the package's one module that reads
// `node:fs`, kept out of the main entry so the pipeline loads in a browser.

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DumpConfig } from "./config.ts";
import { FileDump, type FileSystem } from "./dump.ts";

/** Node's file system, through its synchronous calls. */
export const nodeFileSystem: FileSystem = Object.freeze({
  mkdirp(dir: string): void {
    mkdirSync(dir, { recursive: true, mode: 0o755 });
  },
  size(path: string): number {
    return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  },
  exists(path: string): boolean {
    return existsSync(path);
  },
  rename(from: string, to: string): void {
    renameSync(from, to);
  },
  append(path: string, data: string): void {
    appendFileSync(path, data, { encoding: "utf8", mode: 0o644 });
  },
  join(dir: string, name: string): string {
    return join(dir, name);
  },
});

/** A dump configured by `config`, writing Node's files. */
export function nodeFileDump(config: DumpConfig): FileDump {
  return new FileDump(config, nodeFileSystem);
}
