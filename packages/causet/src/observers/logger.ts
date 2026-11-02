// The logger: one record per execution as it starts, on the `causet.exec`
// target, at the level the message chooses, with the fields it selects.

import type { LogField, Payload } from "../message.ts";
import { causalExecutionId } from "../meta.ts";
import {
  type BugReport,
  type Execution,
  type InlineCall,
  type Observer,
  phaseDebug,
  type Refusal,
  sentExecution,
} from "../observe.ts";
import { type LogSink, type LogValue, logSink, TARGET } from "./log.ts";

/** What a logger is made with. */
export interface LoggerOptions {
  /** Added to every record, to tell several Stores apart: a node's name, say. */
  readonly label?: string;
  /** Where its records go; the current sink (`setLogSink`) at each record unless given. */
  readonly sink?: LogSink;
}

// A message's selected fields as `name=value` pairs, space-separated, as the
// other ports write them; `undefined` when it selects none.
function joined(fields: readonly LogField[]): string | undefined {
  if (fields.length === 0) return undefined;
  let out = "";
  for (const [name, value] of fields) out += out === "" ? `${name}=${value}` : ` ${name}=${value}`;
  return out;
}

/**
 * Logs every execution as it starts, with the scheduler time, the optional
 * label, the category, `type`, kind, destination path, metadata (`id`,
 * `causal`, `depth`, `answers` for an Event) and, if the message selects
 * any, its `fields`. A refused Action is logged with `refused` (what refused
 * it), `sent` and `causal` (where it came from); a child's Action reduced
 * inline with `within`, its parent's execution, at that execution's time,
 * and `root_guard_skipped` when its mount has a root guard the call did not
 * run. All at the level the message chooses. A bug report is logged at
 * error level. With the sink keeping nothing at a message's level, an
 * execution costs a level check.
 */
export class Logger implements Observer {
  readonly #label: string | undefined;
  readonly #sink: LogSink | undefined;

  constructor(options: LoggerOptions = {}) {
    this.#label = options.label;
    this.#sink = options.sink;
  }

  #execution(e: Execution, payload: Payload): void {
    const level = payload.message.level(payload.value);
    const sink = this.#sink ?? logSink();
    if (!sink.enabled(level, TARGET)) return;
    const fields = new Map<string, LogValue>([["time", e.meta.time]]);
    if (this.#label !== undefined) fields.set("label", this.#label);
    fields.set("category", e.category);
    fields.set("type", e.message);
    fields.set("kind", e.kind);
    fields.set("path", e.path);
    fields.set("id", e.meta.id);
    fields.set("causal", causalExecutionId(e.meta));
    fields.set("depth", e.meta.depth);
    if (e.answers !== undefined) fields.set("answers", e.answers);
    const selected = joined(payload.message.fields(payload.value));
    if (selected !== undefined) fields.set("fields", selected);
    sink.log({ level, target: TARGET, message: "", fields });
  }

  actionStart(e: Execution, payload: Payload): void {
    this.#execution(e, payload);
  }

  effectStart(e: Execution, payload: Payload): void {
    this.#execution(e, payload);
  }

  eventStart(e: Execution, payload: Payload): void {
    this.#execution(e, payload);
  }

  actionRefused(r: Refusal, payload: Payload): void {
    const level = payload.message.level(payload.value);
    const sink = this.#sink ?? logSink();
    if (!sink.enabled(level, TARGET)) return;
    const fields = new Map<string, LogValue>([["time", r.time]]);
    if (this.#label !== undefined) fields.set("label", this.#label);
    fields.set("category", "action");
    fields.set("type", r.message);
    fields.set("kind", r.kind);
    fields.set("path", r.path);
    fields.set("refused", r.by);
    fields.set("sent", r.sent.kind);
    const causal = sentExecution(r.sent);
    if (causal !== undefined) fields.set("causal", causal);
    const selected = joined(payload.message.fields(payload.value));
    if (selected !== undefined) fields.set("fields", selected);
    sink.log({ level, target: TARGET, message: "", fields });
  }

  inlineAction(i: InlineCall, payload: Payload): void {
    const level = payload.message.level(payload.value);
    const sink = this.#sink ?? logSink();
    if (!sink.enabled(level, TARGET)) return;
    const fields = new Map<string, LogValue>([["time", i.time]]);
    if (this.#label !== undefined) fields.set("label", this.#label);
    fields.set("category", "action");
    fields.set("type", i.message);
    fields.set("kind", i.kind);
    fields.set("path", i.path);
    fields.set("within", i.within);
    if (i.rootGuardSkipped) fields.set("root_guard_skipped", true);
    const selected = joined(payload.message.fields(payload.value));
    if (selected !== undefined) fields.set("fields", selected);
    sink.log({ level, target: TARGET, message: "", fields });
  }

  bug(report: BugReport): void {
    const sink = this.#sink ?? logSink();
    if (!sink.enabled("error", TARGET)) return;
    const fields = new Map<string, LogValue>();
    if (this.#label !== undefined) fields.set("label", this.#label);
    const place = report.place;
    if (place !== undefined) {
      fields.set("phase", phaseDebug(place.phase));
      if (place.at !== undefined) fields.set("id", place.at);
      fields.set("path", place.path);
      fields.set("sequence", place.sequence);
    }
    fields.set("file", report.file);
    fields.set("line", report.line);
    const named = joined(report.fields);
    if (named !== undefined) fields.set("fields", named);
    sink.log({
      level: "error",
      target: TARGET,
      message: `bug condition: ${report.message}`,
      fields,
    });
  }
}
