// Invariants over several nodes: each node publishes a view of its State
// into a named group, and the group's checks read the views, after every
// root input of any member.

import { string as quoted } from "../debug.ts";
import { errorMessage } from "../errors.ts";
import { fail } from "./run.ts";

/** Why a group's checks run. */
export type GroupStep =
  /** The check was just added, on the views as they are. */
  | { readonly step: "added" }
  /** `node` joined the group with its first view. */
  | { readonly step: "published"; readonly node: string }
  /** A root input of `node` settled, and its views were refreshed. */
  | { readonly step: "settled"; readonly node: string }
  /** `node` restarted, and its view is the restored State's. */
  | { readonly step: "restarted"; readonly node: string };

/**
 * A shared invariant: what is wrong across the views, if anything. The
 * views are by node name, in name order.
 */
export type GroupCheck<V> = (views: ReadonlyMap<string, V>, step: GroupStep) => string | undefined;

const added: GroupStep = Object.freeze({ step: "added" });

function describe(step: GroupStep): string {
  switch (step.step) {
    case "added":
      return "when the check was added";
    case "published":
      return `when ${step.node} published`;
    case "settled":
      return `after a root input of ${step.node}`;
    case "restarted":
      return `when ${step.node} restarted`;
  }
}

/**
 * A named group of nodes whose views shared checks read. All its members
 * publish the same type of view. A test makes one, adds its checks, and has
 * nodes publish into it with `Node.publish`.
 */
export class Group<V> {
  /** The group's name, part of its failures' keys. */
  readonly name: string;
  // By node name, kept in name order so that a check that walks them sees
  // the same order in every run and every port.
  #views = new Map<string, V>();
  readonly #checks: Array<{ readonly name: string; readonly check: GroupCheck<V> }> = [];

  constructor(name: string) {
    this.name = name;
  }

  /**
   * Adds a shared invariant. It runs now, then whenever a member publishes,
   * settles a root input or restarts. A violation fails the run with the
   * key `group <group>: invariant "<name>"`; a throw of the check itself is
   * keyed `... panicked`. Its captures are its memory.
   */
  check(name: string, check: GroupCheck<V>): void {
    const entry = { name, check };
    this.#checks.push(entry);
    this.#run([entry], added);
  }

  /** The views as they are, by node name, in name order. */
  get views(): ReadonlyMap<string, V> {
    return this.#views;
  }

  /** `node`'s view goes, without running checks. */
  leave(node: string): void {
    this.#views.delete(node);
  }

  /** @internal `node` joins with its first view, then the checks run; a failing one leaves no member behind. */
  join(node: string, view: V): void {
    if (this.#views.has(node)) {
      throw new Error(`group ${this.name}: node ${quoted(node)} has already published`);
    }
    this.#views.set(node, view);
    this.#views = new Map([...this.#views].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    try {
      this.run({ step: "published", node });
    } catch (e) {
      this.leave(node);
      throw e;
    }
  }

  /** @internal Replaces `node`'s view, without running checks. */
  update(node: string, view: V): void {
    this.#views.set(node, view);
  }

  /** @internal Runs every check. */
  run(step: GroupStep): void {
    this.#run(this.#checks, step);
  }

  #run(
    checks: ReadonlyArray<{ readonly name: string; readonly check: GroupCheck<V> }>,
    step: GroupStep,
  ): void {
    for (const { name, check } of checks) {
      let wrong: string | undefined;
      try {
        wrong = check(this.#views, step);
      } catch (e) {
        fail(`group ${this.name}: invariant ${quoted(name)} panicked`, errorMessage(e));
      }
      if (wrong !== undefined) {
        fail(
          `group ${this.name}: invariant ${quoted(name)}`,
          `group ${this.name}, ${describe(step)}: invariant ${quoted(name)}: ${wrong}`,
        );
      }
    }
  }
}
