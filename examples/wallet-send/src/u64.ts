// 64-bit words for the example's hashes (UTXO commitments, Merkle nodes),
// computed on two unsigned 32-bit halves, as the test generator's SplitMix64
// is: the same bits as the Rust port's `u64` arithmetic, without allocating
// a `bigint` for every step. A finished hash leaves as a `bigint`.

// The result of the last operation, as two unsigned 32-bit halves: module
// state, so that an operation allocates nothing.
export let hi = 0;
export let lo = 0;

/** The word `h:l` as a `bigint`. */
export function toBigInt(h: number, l: number): bigint {
  return (BigInt(h) << 32n) | BigInt(l);
}

/** The high half of a `bigint` word. */
export function hiOf(x: bigint): number {
  return Number((x >> 32n) & 0xffffffffn);
}

/** The low half of a `bigint` word. */
export function loOf(x: bigint): number {
  return Number(x & 0xffffffffn);
}

// (ah:al) * (bh:bl) modulo 2^64. The low halves' full product is made from
// 16-bit pieces, each exact in a double; the cross terms only reach the high
// half, where `Math.imul` keeps their low 32 bits.
export function mul(ah: number, al: number, bh: number, bl: number): void {
  const a0 = al & 0xffff;
  const a1 = al >>> 16;
  const b0 = bl & 0xffff;
  const b1 = bl >>> 16;
  const p00 = a0 * b0;
  const p01 = a0 * b1;
  const p10 = a1 * b0;
  const p11 = a1 * b1;
  const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
  const l = (mid & 0xffff) * 0x10000 + (p00 & 0xffff);
  const carry = p11 + (p01 >>> 16) + (p10 >>> 16) + Math.floor(mid / 0x10000);
  hi = (carry + Math.imul(al, bh) + Math.imul(ah, bl)) >>> 0;
  lo = l >>> 0;
}

/** (ah:al) + (bh:bl) modulo 2^64. */
export function add(ah: number, al: number, bh: number, bl: number): void {
  const l = al + bl;
  hi = (ah + bh + (l > 0xffffffff ? 1 : 0)) >>> 0;
  lo = l >>> 0;
}

/** SplitMix64's finalizer, as the Rust port's ledger mixes. */
export function mix(h: number, l: number): void {
  // x ^= x >> 30; x *= 0xbf58476d1ce4e5b9
  let xl = (l ^ ((l >>> 30) | (h << 2))) >>> 0;
  let xh = (h ^ (h >>> 30)) >>> 0;
  mul(xh, xl, 0xbf58476d, 0x1ce4e5b9);
  // x ^= x >> 27; x *= 0x94d049bb133111eb
  xl = (lo ^ ((lo >>> 27) | (hi << 5))) >>> 0;
  xh = (hi ^ (hi >>> 27)) >>> 0;
  mul(xh, xl, 0x94d049bb, 0x133111eb);
  // x ^ (x >> 31)
  const zl = (lo ^ ((lo >>> 31) | (hi << 1))) >>> 0;
  hi = (hi ^ (hi >>> 31)) >>> 0;
  lo = zl;
}
