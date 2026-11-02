// The projection crate's documented example, shared by the hand-written and
// the generated tests: says when an id is seen again within a minute of its
// last sighting.

import type { Projection } from "../../src/projection/index.ts";

/** A sighting of `id` at event time `at`. */
export interface Seen {
  readonly at: number;
  readonly id: number;
}

export const MINUTE = 60_000;

/** Sightings from `[at, id]` pairs. */
export function seen(log: ReadonlyArray<readonly [number, number]>): Seen[] {
  return log.map(([at, id]) => ({ at, id }));
}

/** Outputs `id@at` when an id is seen again within a minute of its last sighting. */
export class Repeats implements Projection<Seen, string> {
  readonly name = "repeats";
  readonly retentionMs = MINUTE;
  // The newest event time seen: records arrive late and out of order, so the
  // window is measured from here, never from the record at hand.
  #watermark = 0;
  // Each id's newest sighting within the window.
  readonly #last = new Map<number, number>();

  process(s: Seen): string[] {
    this.#watermark = Math.max(this.#watermark, s.at);
    const horizon = Math.max(0, this.#watermark - MINUTE);
    // Older than the window: a warm-up would not see it either.
    if (s.at < horizon) return [];
    const out: string[] = [];
    const before = this.#last.get(s.id);
    if (before !== undefined && Math.abs(s.at - before) <= MINUTE) out.push(`${s.id}@${s.at}`);
    this.#last.set(s.id, Math.max(before ?? 0, s.at));
    for (const [id, at] of this.#last) if (at < horizon) this.#last.delete(id);
    return out;
  }
}
