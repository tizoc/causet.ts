// The domain values wallet send works with, without cryptography.
//
// Owners and RPC IDs are small numbers. Commitments, roots and block hashes
// are 64-bit words, the Rust port's `u64`, so they are `bigint`s: exact, and
// ordered as unsigned numbers. Amounts, nonces and leaf indexes stay far
// below 2^53, so they are numbers.

import { Debug } from "causet";
import * as u64 from "./u64.ts";

/** A wallet owner (a public key's hash). */
export type Owner = number;

/** A UTXO's commitment: a hash of the UTXO. */
export type Commitment = bigint;

/** The UTXO tree's root. */
export type Root = bigint;

/** A block's hash. */
export type BlockHash = bigint;

/** An RPC's identity. */
export type RpcId = number;

/** The base currency's token. */
export const BASE_TOKEN = 0;

/** A transaction takes at most this many inputs. */
export const MAX_INPUTS = 124;

/** Who may spend a UTXO. */
export type Recipient =
  | { readonly kind: "key"; readonly owner: Owner }
  | { readonly kind: "script" };

export interface Utxo {
  readonly recipient: Recipient;
  readonly token: number;
  readonly amount: number;
  /** Attached data; spendable base-currency UTXOs carry none. */
  readonly data: number;
  readonly nonce: number;
}

/** A plain base-currency UTXO of `owner`. */
export function baseUtxo(owner: Owner, amount: number, nonce: number): Utxo {
  return { recipient: { kind: "key", owner }, token: BASE_TOKEN, amount, data: 0, nonce };
}

/** Whether `utxo` may be spent by `owner`'s key. */
export function ownedBy(utxo: Utxo, owner: Owner): boolean {
  return utxo.recipient.kind === "key" && utxo.recipient.owner === owner;
}

export function sameUtxo(a: Utxo | undefined, b: Utxo | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.recipient.kind === b.recipient.kind &&
    (a.recipient.kind === "script" ||
      a.recipient.owner === (b.recipient as { readonly owner: Owner }).owner) &&
    a.token === b.token &&
    a.amount === b.amount &&
    a.data === b.data &&
    a.nonce === b.nonce
  );
}

// FNV-1a over a word's eight little-endian bytes, folded into hi:lo. Words
// here are below 2^53, so a number holds each exactly.
function fnvWord(word: number, state: { h: number; l: number }): void {
  let low = word >>> 0;
  let high = Math.floor(word / 0x100000000);
  for (let i = 0; i < 8; i++) {
    const byte = i < 4 ? low & 0xff : high & 0xff;
    if (i < 4) low >>>= 8;
    else high >>>= 8;
    // (hash ^ byte) * 0x100000001b3, modulo 2^64.
    const l = (state.l ^ byte) >>> 0;
    const product = l * 0x1b3;
    const carry = Math.floor(product / 0x100000000);
    state.h = (state.h * 0x1b3 + l * 0x100 + carry) >>> 0;
    state.l = product >>> 0;
  }
}

/** Its commitment: FNV-1a over its fields, stable across platforms and ports. */
export function commitment(utxo: Utxo): Commitment {
  const [kind, owner] = utxo.recipient.kind === "key" ? [1, utxo.recipient.owner] : [2, 0];
  const state = { h: 0xcbf29ce4, l: 0x84222325 };
  for (const word of [kind, owner, utxo.token, utxo.amount, utxo.data, utxo.nonce]) {
    fnvWord(word, state);
  }
  return u64.toBigInt(state.h, state.l);
}

/** A key UTXO must carry an amount; the error when it does not. */
export function keyUtxoAmountError(utxo: Utxo): string | undefined {
  return utxo.recipient.kind === "key" && utxo.amount === 0
    ? "key utxo with zero amount"
    : undefined;
}

/** A wallet-send RPC request. */
export interface SendRequest {
  readonly from: Owner;
  readonly to: Owner;
  readonly amount: number;
  readonly fee: number | undefined;
  readonly memo: string;
}

export function sameRequest(a: SendRequest, b: SendRequest): boolean {
  return (
    a.from === b.from &&
    a.to === b.to &&
    a.amount === b.amount &&
    a.fee === b.fee &&
    a.memo === b.memo
  );
}

/** A wallet-send RPC's answer. */
export interface SendResponse {
  readonly queued: boolean;
  readonly error: string | undefined;
  readonly txId: number | undefined;
}

export function rejected(error: string): SendResponse {
  return { queued: false, error, txId: undefined };
}

/** A proved transaction, ready for the mempool. */
export interface SubmittedTx {
  readonly hash: number;
  readonly inputs: readonly Commitment[];
  readonly outputs: readonly Utxo[];
}

/** Two commitments, roots or block hashes in their unsigned order. */
export function compareWords(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Printers in the Rust port's `Debug` form, for the messages that name these
// values, as the other ports' do.

export const showOwner = (owner: Owner): string => `Owner(${owner})`;
export const showRpc = (rpc: RpcId): string => `RpcId(${rpc})`;
export const showCommitment = (c: Commitment): string => `Commitment(${c})`;
export const showRoot = (root: Root): string => `Root(${root})`;

export function showUtxo(u: Utxo): string {
  const recipient = u.recipient.kind === "key" ? `Key(${showOwner(u.recipient.owner)})` : "Script";
  return Debug.record("Utxo", [
    ["recipient", recipient],
    ["token", Debug.int(u.token)],
    ["amount", Debug.int(u.amount)],
    ["data", Debug.int(u.data)],
    ["nonce", Debug.int(u.nonce)],
  ]);
}

export function showResponse(r: SendResponse): string {
  return Debug.record("SendResponse", [
    ["queued", Debug.bool(r.queued)],
    ["error", Debug.option(Debug.string, r.error)],
    ["tx_id", Debug.option(Debug.int, r.txId)],
  ]);
}
