// Bug reports: `bugCondition` reports a state the code believes impossible,
// and the caller carries on with its fallback. The same in every build:
// nothing faults, nothing is cancelled or rolled back.
//
// While a Store runs a root input, reports wait in a buffer; the Store takes
// them at fixed points, so each has an exact place in the run, and gives
// them to its observers. Elsewhere (a Service's callback, a plain unit
// test), a report goes to the process's hook. JavaScript runs one thread,
// so the buffer is a module-level stack of scopes, one per root input being
// run (a Store run from inside another's handler opens a second).

import { debugValue } from "./debug.ts";
import type { BugReport, Phase } from "./observe.ts";

/** A report waiting for the Store, with the place it was tagged with, if any. */
export interface PendingBug {
  readonly message: string;
  readonly fields: ReadonlyArray<readonly [string, string]>;
  readonly file: string;
  readonly line: number;
  // Set as the report leaves a guard, an inline child or a lowerer, whose
  // code made it: the Store's default place would name the wrong mount.
  tag: { readonly phase: Phase; readonly mount: number } | undefined;
}

// The innermost scope's reports, and the outer scopes' set aside. A scope
// with none shares `none`, which is never written to, so that a root input
// that reports nothing allocates nothing here.
const none: PendingBug[] = [];
let reports: PendingBug[] = none;
const outer: PendingBug[][] = [];
let depth = 0;

// Reports waiting in any scope: the Store's fast path reads this one number
// and, almost always, finds nothing to take.
let waiting = 0;

/** Where reports made outside any Store go unless a hook is set: standard error. */
export function defaultBugHook(report: BugReport): void {
  console.error(`causet: bug condition at ${report.file}:${report.line}: ${report.message}`);
}

let hook: (report: BugReport) => void = defaultBugHook;

/**
 * Where reports made outside any Store go: a Service's callbacks, helpers
 * called from plain tests. Replaces the previous hook.
 */
export function setBugHook(f: (report: BugReport) => void): void {
  hook = f;
}

// This file's directory: frames of causet's own kernel are skipped when
// finding where a report, an invariant or a fault came from.
const kernelDirectory = new URL(".", import.meta.url).href;

// A frame is `at name (file:line:column)` or `at file:line:column` in V8,
// `name@file:line:column` in other engines.
function frameLocation(frame: string): { file: string; line: number } | undefined {
  let text = frame.trim();
  if (text.endsWith(")")) text = text.slice(text.lastIndexOf("(") + 1, -1);
  else if (text.startsWith("at ")) text = text.slice(3);
  else text = text.slice(text.indexOf("@") + 1);
  const match = /^(.*):(\d+):\d+$/.exec(text);
  if (match === null) return undefined;
  return { file: match[1] as string, line: Number(match[2]) };
}

function isKernelFrame(file: string): boolean {
  if (!file.startsWith(kernelDirectory)) return false;
  // The guide's example application lives below the kernel; its frames
  // count. The test library's do not: it calls into the Store on a test's
  // behalf, so the place of an invariant a `Node` adds, or of an error its
  // code throws, is the line of the test that called it.
  const rest = file.slice(kernelDirectory.length);
  return !rest.includes("/") || rest.startsWith("test/");
}

/**
 * The first place in `stack` outside causet's kernel and the runtime's own
 * code, as a file and a line; the first place at all when there is none.
 */
export function locationIn(stack: string | undefined): { file: string; line: number } {
  let first: { file: string; line: number } | undefined;
  for (const frame of (stack ?? "").split("\n")) {
    if (!frame.trimStart().startsWith("at ") && !frame.includes("@")) continue;
    const location = frameLocation(frame);
    if (location === undefined) continue;
    first ??= location;
    if (isKernelFrame(location.file) || location.file.startsWith("node:")) continue;
    return { file: location.file.replace(/^file:\/\//, ""), line: location.line };
  }
  return first === undefined
    ? { file: "", line: 0 }
    : { file: first.file.replace(/^file:\/\//, ""), line: first.line };
}

/** Where the code that called into causet is: for reports and invariants. */
export function callerLocation(): { file: string; line: number } {
  return locationIn(new Error().stack);
}

/** A report outside any Store, or a pending one given its place. */
export function intoReport(p: PendingBug, place: BugReport["place"]): BugReport {
  return { message: p.message, fields: p.fields, file: p.file, line: p.line, place };
}

/** Fields as a report keeps them: each value by its `Debug` form. */
export type BugFields =
  | ReadonlyArray<readonly [string, unknown]>
  | { readonly [name: string]: unknown };

function printed(fields: BugFields | undefined): ReadonlyArray<readonly [string, string]> {
  if (fields === undefined) return [];
  const entries = Array.isArray(fields)
    ? (fields as ReadonlyArray<readonly [string, unknown]>)
    : Object.entries(fields);
  return entries.map(([name, value]) => [name, debugValue(value)] as const);
}

/**
 * Reports a state the code believes impossible, then returns: the caller
 * carries on with its fallback. The same in every build.
 *
 * ```ts
 * if (index >= list.length) {
 *   bugCondition("the index is past the list", { index, length: list.length });
 *   return false; // the fallback
 * }
 * ```
 *
 * Inside a Store's run the report reaches the observers (`Observer.bug`)
 * with its place. Elsewhere it goes to the hook set by `setBugHook`. Tests
 * check the reports after a run (`BugLog`), so they exercise the same
 * fallback production takes.
 */
export function bugCondition(message: string, fields?: BugFields): void {
  const { file, line } = callerLocation();
  const p: PendingBug = { message, fields: printed(fields), file, line, tag: undefined };
  if (depth > 0) {
    if (reports === none) reports = [];
    reports.push(p);
    waiting++;
  } else {
    hook(intoReport(p, undefined));
  }
}

/** Whether any report waits: the Store's fast path. */
export function bugsPending(): boolean {
  return waiting !== 0;
}

/**
 * Gives the reports waiting untagged a place: they were made by code that
 * has just returned (a guard, an inline child, a lowerer).
 */
export function tagBugs(phase: Phase, mount: number): void {
  if (waiting === 0) return;
  for (const r of reports) if (r.tag === undefined) r.tag = { phase, mount };
}

/** Takes the reports waiting in the innermost scope, oldest first. */
export function takeBugs(): readonly PendingBug[] {
  if (reports.length === 0) return none;
  const taken = reports;
  reports = none;
  waiting -= taken.length;
  return taken;
}

/** Opens a scope: a Store's root input, or a Harness reduction. */
export function enterBugScope(): void {
  depth++;
  outer.push(reports);
  reports = none;
}

/**
 * Closes the innermost scope. Every exit takes its reports first; anything
 * left (a throw out of a Harness reducer) is dropped, and no longer counts.
 */
export function leaveBugScope(): void {
  depth--;
  waiting -= reports.length;
  reports = outer.pop() ?? none;
}
