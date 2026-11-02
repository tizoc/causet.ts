// Shared counters, clocks and identity helpers.

import { Debug } from "causet";
import type { DialId, TransportEvent } from "p2p";
import type { Req, Resp } from "../../src/index.ts";

export const ms = 1_000_000;
export const start = 1_000 * ms;

/** Counted over the whole check, for the floors at its end. */
export const counted = {
  offered: 0,
  refused: 0,
  answered: 0,
  bounces: 0,
  rebound: 0,
  retries: 0,
  retrying: 0,
  overtaken: 0,
  kept: 0,
  callbacks: 0,
  callbacksRefused: 0,
  intents: 0,
  intentsRefused: 0,
};

export type Event = TransportEvent<Req, Resp>;

export function sameDial(a: DialId | undefined, b: DialId | undefined): boolean {
  return a === undefined ? b === undefined : b !== undefined && a.equals(b);
}

export function debug(value: unknown): string {
  return Debug.debugValue(value);
}
