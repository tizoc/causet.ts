// Where log records go. JavaScript has no standard logging library like
// Rust's `tracing` or OCaml's `Logs`, so the port defines the smallest
// interface a logger needs: a level check, asked before anything is built,
// and a function that takes one finished record. An application adapts it
// to pino, winston or the browser console in a few lines; the port ships a
// console sink and one that keeps records in memory for tests.

import type { Timestamp } from "../ids.ts";
import type { Level } from "../message.ts";

/** The target every execution is logged on. */
export const TARGET = "causet.exec";

/** A structured field's value. */
export type LogValue = string | number | bigint | boolean;

/** One log record. */
export interface LogRecord {
  readonly level: Level;
  /** What logged it, such as `causet.exec`: a sink can filter by it. */
  readonly target: string;
  /** The record's text; empty for an execution, whose fields say everything. */
  readonly message: string;
  /** The structured fields, in the order they were given. */
  readonly fields: ReadonlyMap<string, LogValue>;
}

/**
 * Where log records go. `enabled` is asked before a record is built, so a
 * sink that keeps nothing at a level makes logging at it cost one call.
 */
export interface LogSink {
  /** Whether a record at `level` on `target` would be kept. */
  enabled(level: Level, target: string): boolean;
  /** Takes one record that `enabled` allowed. */
  log(record: LogRecord): void;
}

const ranks: ReadonlyMap<Level, number> = new Map<Level, number>([
  ["trace", 0],
  ["debug", 1],
  ["info", 2],
  ["warn", 3],
  ["error", 4],
]);

/** Whether `level` is `threshold` or more severe. */
export function atLeast(level: Level, threshold: Level): boolean {
  return (ranks.get(level) ?? 0) >= (ranks.get(threshold) ?? 0);
}

/** A sink that keeps nothing: every level check says no. */
export const silentSink: LogSink = Object.freeze({
  enabled: () => false,
  log: () => {},
});

// As with `tracing` and `Logs`, nothing is logged until the application
// says where logs go.
let current: LogSink = silentSink;

/** The sink loggers without their own, and `logAt`, write to. It keeps nothing unless set. */
export function logSink(): LogSink {
  return current;
}

/** Sets the sink loggers without their own, and `logAt`, write to. Returns the one it replaces. */
export function setLogSink(sink: LogSink): LogSink {
  const previous = current;
  current = sink;
  return previous;
}

/** The console methods `consoleSink` writes with. */
export interface ConsoleLike {
  debug(line: string): void;
  info(line: string): void;
  warn(line: string): void;
  error(line: string): void;
}

/** A record as one line: `DEBUG causet.exec: message key=value key=value`. */
export function formatRecord(record: LogRecord): string {
  let line = `${record.level.toUpperCase()} ${record.target}:`;
  if (record.message !== "") line += ` ${record.message}`;
  for (const [name, value] of record.fields) line += ` ${name}=${String(value)}`;
  return line;
}

/**
 * A sink that writes each record at `level` or above (`info` unless given)
 * to the console as one line. `trace` goes to `console.debug`, since
 * `console.trace` prints a stack.
 */
export function consoleSink(
  options: { readonly level?: Level; readonly console?: ConsoleLike } = {},
): LogSink {
  const threshold = options.level ?? "info";
  const out = options.console ?? globalThis.console;
  return {
    enabled: (level) => atLeast(level, threshold),
    log(record) {
      const line = formatRecord(record);
      switch (record.level) {
        case "trace":
        case "debug":
          out.debug(line);
          break;
        case "info":
          out.info(line);
          break;
        case "warn":
          out.warn(line);
          break;
        case "error":
          out.error(line);
          break;
      }
    },
  };
}

/** Keeps every record at `level` or above (every record unless given), for tests. */
export class MemorySink implements LogSink {
  readonly #threshold: Level;
  readonly #records: LogRecord[] = [];

  constructor(level: Level = "trace") {
    this.#threshold = level;
  }

  /** The records kept, in the order they were logged. */
  get records(): readonly LogRecord[] {
    return this.#records;
  }

  enabled(level: Level): boolean {
    return atLeast(level, this.#threshold);
  }

  log(record: LogRecord): void {
    this.#records.push(record);
  }

  /** Forgets the records kept so far. */
  clear(): void {
    this.#records.length = 0;
  }
}

/**
 * Logs at `level` stamped with a scheduler time, never the system clock,
 * for reducers and handlers: `logAt("info", meta.time, "stale job", { job: id })`.
 * The record's fields are `time`, then `fields` in order. It goes to the
 * current sink (`setLogSink`) on `target`, `causet.exec` unless given.
 */
export function logAt(
  level: Level,
  time: Timestamp,
  message: string,
  fields: Readonly<Record<string, LogValue>> = {},
  target: string = TARGET,
): void {
  const sink = current;
  if (!sink.enabled(level, target)) return;
  const all = new Map<string, LogValue>([["time", time]]);
  for (const [name, value] of Object.entries(fields)) all.set(name, value);
  sink.log({ level, target, message, fields: all });
}
