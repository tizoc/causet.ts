// The log's records: what nodes report, typed. A record has its sender, the
// sender's run, an event ID unique within the run, and its event time.

import { Debug } from "causet";

/** Who reported a record: a node, in one run of it. */
export interface EventIdentity {
  readonly sender: string;
  readonly runId: string;
  readonly eventId: number;
}

/** A produced block, as its producer reports it. */
export interface ProducedBlockObservation {
  readonly producedAtMs: number;
  readonly blockHash: string;
  readonly parentHash: string | undefined;
  readonly blockHeight: number;
  readonly globalSlot: number;
}

/** A block a node adopted as its best tip. */
export interface ChainBlockContextObservation {
  readonly blockHash: string;
  readonly parentHash: string | undefined;
  readonly height: number;
  readonly globalSlot: number;
}

export type Event =
  /** A node produced a block and injected it. */
  | { readonly kind: "produced"; readonly block: ProducedBlockObservation }
  /** A node adopted a block as its best tip. */
  | { readonly kind: "tip_adopted"; readonly tip: ChainBlockContextObservation }
  /** Anything else: chain placement ignores it. */
  | { readonly kind: "other" };

export interface Record {
  readonly sender: string;
  readonly runId: string;
  readonly eventId: number;
  /** When it happened, by the sender's clock. */
  readonly timestampMs: number;
  readonly event: Event;
}

export function identity(record: Record): EventIdentity {
  return { sender: record.sender, runId: record.runId, eventId: record.eventId };
}

/** Identities in the other ports' order: by sender, then run, then event ID. */
export function compareIdentity(a: EventIdentity, b: EventIdentity): number {
  if (a.sender !== b.sender) return a.sender < b.sender ? -1 : 1;
  if (a.runId !== b.runId) return a.runId < b.runId ? -1 : 1;
  return a.eventId - b.eventId;
}

export function sameIdentity(a: EventIdentity, b: EventIdentity): boolean {
  return a.sender === b.sender && a.runId === b.runId && a.eventId === b.eventId;
}

/**
 * An identity as a `Map` key. The parts are JSON-quoted, so that two
 * identities never share a key whatever characters their names hold.
 */
export function identityKey(id: EventIdentity): string {
  return JSON.stringify([id.sender, id.runId, id.eventId]);
}

/** Its event time, for the projector: a time before 1970 reads as 0. */
export function timeMs(record: Record): number {
  return Math.max(0, record.timestampMs);
}

// Printers in the Rust port's `Debug` form, so that this port's outputs and
// failure messages compare with the other ports' as text.

const { int, string, option, record: struct } = Debug;

export function showIdentity(id: EventIdentity): string {
  return struct("EventIdentity", [
    ["sender", string(id.sender)],
    ["run_id", string(id.runId)],
    ["event_id", int(id.eventId)],
  ]);
}

export function showProduced(p: ProducedBlockObservation): string {
  return struct("ProducedBlockObservation", [
    ["produced_at_ms", int(p.producedAtMs)],
    ["block_hash", string(p.blockHash)],
    ["parent_hash", option(string, p.parentHash)],
    ["block_height", int(p.blockHeight)],
    ["global_slot", int(p.globalSlot)],
  ]);
}

export function showContext(o: ChainBlockContextObservation): string {
  return struct("ChainBlockContextObservation", [
    ["block_hash", string(o.blockHash)],
    ["parent_hash", option(string, o.parentHash)],
    ["height", int(o.height)],
    ["global_slot", int(o.globalSlot)],
  ]);
}

export function showEvent(event: Event): string {
  switch (event.kind) {
    case "produced":
      return `Produced(${showProduced(event.block)})`;
    case "tip_adopted":
      return `TipAdopted(${showContext(event.tip)})`;
    case "other":
      return "Other";
  }
}

export function showRecord(r: Record): string {
  return struct("Record", [
    ["sender", string(r.sender)],
    ["run_id", string(r.runId)],
    ["event_id", int(r.eventId)],
    ["timestamp_ms", int(r.timestampMs)],
    ["event", showEvent(r.event)],
  ]);
}
