// XXH3-64 with seed 0 and the default secret, bit for bit the algorithm the
// Rust port names mount identities with (and the OCaml port's xxh3.ml), so
// every port gives a path the same identity. Mount identities are computed
// once per mount, at freeze, so this works on `bigint`s masked to 64 bits
// rather than splitting into 32-bit halves: clarity over speed.

const mask = 0xffff_ffff_ffff_ffffn;
const mask32 = 0xffff_ffffn;

const prime32_1 = 0x9e3779b1n;
const prime32_2 = 0x85ebca77n;
const prime32_3 = 0xc2b2ae3dn;
const prime64_1 = 0x9e3779b185ebca87n;
const prime64_2 = 0xc2b2ae3d27d4eb4fn;
const prime64_3 = 0x165667b19e3779f9n;
const prime64_4 = 0x85ebca77c2b2ae63n;
const prime64_5 = 0x27d4eb2f165667c5n;

const secretHex =
  "b8fe6c3923a44bbe7c01812cf721ad1cded46de9839097db7240a4a4b7b3671fcb79e64eccc0e578825ad07dccff7221b8084674f743248ee03590e6813a264c3c2852bb91c300cb88d0658b1b532ea371644897a20df94e3819ef46a9deacd8a8fa763fe39c343ff9dcbbc7c70b4f1d8a51e04bcdb45931c89f7ec9d9787364eac5ac8334d3ebc3c581a0fffa1363eb170ddd51b7f0da49d316552629d4689e2b16be587d47a1fc8ff8b8d17ad031ce45cb3a8f95160428afd7fbcabb4b407e";

const secret = Uint8Array.from(secretHex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
const secretLength = secret.length;
const stripeLength = 64;

const add = (a: bigint, b: bigint): bigint => (a + b) & mask;
const mul = (a: bigint, b: bigint): bigint => (a * b) & mask;
const shr = (v: bigint, n: bigint): bigint => v >> n;
const shl = (v: bigint, n: bigint): bigint => (v << n) & mask;
const rotl = (v: bigint, n: bigint): bigint => shl(v, n) | shr(v, 64n - n);
const xorshift = (v: bigint, s: bigint): bigint => v ^ shr(v, s);

function read64(b: Uint8Array, i: number): bigint {
  let v = 0n;
  for (let k = 7; k >= 0; k--) v = (v << 8n) | BigInt(b[i + k] as number);
  return v;
}

function read32(b: Uint8Array, i: number): bigint {
  let v = 0n;
  for (let k = 3; k >= 0; k--) v = (v << 8n) | BigInt(b[i + k] as number);
  return v;
}

// The 128-bit product of two unsigned 64-bit values, folded: low xor high.
function mul128Fold64(a: bigint, b: bigint): bigint {
  const product = a * b;
  return (product & mask) ^ (product >> 64n);
}

function avalanche(v: bigint): bigint {
  return xorshift(mul(xorshift(v, 37n), 0x165667919e3779f9n), 32n);
}

function xxh64Avalanche(v: bigint): bigint {
  let h = v ^ shr(v, 33n);
  h = mul(h, prime64_2);
  h ^= shr(h, 29n);
  h = mul(h, prime64_3);
  return h ^ shr(h, 32n);
}

function strongAvalanche(v: bigint, length: bigint): bigint {
  let h = v ^ rotl(v, 49n) ^ rotl(v, 24n);
  h = mul(h, 0x9fb21c651e98df25n);
  h ^= add(shr(h, 35n), length);
  h = mul(h, 0x9fb21c651e98df25n);
  return xorshift(h, 28n);
}

function swap64(v: bigint): bigint {
  let r = 0n;
  for (let i = 0n; i < 8n; i++) r |= ((v >> (8n * i)) & 0xffn) << (8n * (7n - i));
  return r;
}

function hash1to3(s: Uint8Array): bigint {
  const n = s.length;
  const c = (i: number): bigint => BigInt(s[i] as number);
  const combo = (c(0) << 16n) | (c(n >> 1) << 24n) | c(n - 1) | (BigInt(n) << 8n);
  const flip = read32(secret, 0) ^ read32(secret, 4);
  return xxh64Avalanche(combo ^ flip);
}

function hash4to8(s: Uint8Array): bigint {
  const n = s.length;
  const input1 = read32(s, 0);
  const input2 = read32(s, n - 4);
  const flip = read64(secret, 8) ^ read64(secret, 16);
  const input64 = add(input2, shl(input1, 32n));
  return strongAvalanche(input64 ^ flip, BigInt(n));
}

function hash9to16(s: Uint8Array): bigint {
  const n = s.length;
  const flip1 = read64(secret, 24) ^ read64(secret, 32);
  const flip2 = read64(secret, 40) ^ read64(secret, 48);
  const lo = read64(s, 0) ^ flip1;
  const hi = read64(s, n - 8) ^ flip2;
  return avalanche(add(add(add(BigInt(n), swap64(lo)), hi), mul128Fold64(lo, hi)));
}

function mix16(s: Uint8Array, i: number, si: number): bigint {
  const lo = read64(s, i) ^ read64(secret, si);
  const hi = read64(s, i + 8) ^ read64(secret, si + 8);
  return mul128Fold64(lo, hi);
}

function hash17to128(s: Uint8Array): bigint {
  const n = s.length;
  let acc = mul(BigInt(n), prime64_1);
  if (n > 32) {
    if (n > 64) {
      if (n > 96) {
        acc = add(acc, mix16(s, 48, 96));
        acc = add(acc, mix16(s, n - 64, 112));
      }
      acc = add(acc, mix16(s, 32, 64));
      acc = add(acc, mix16(s, n - 48, 80));
    }
    acc = add(acc, mix16(s, 16, 32));
    acc = add(acc, mix16(s, n - 32, 48));
  }
  acc = add(acc, mix16(s, 0, 0));
  acc = add(acc, mix16(s, n - 16, 16));
  return avalanche(acc);
}

function hash129to240(s: Uint8Array): bigint {
  const n = s.length;
  let acc = mul(BigInt(n), prime64_1);
  for (let i = 0; i < 8; i++) acc = add(acc, mix16(s, 16 * i, 16 * i));
  acc = avalanche(acc);
  for (let i = 8; i < Math.floor(n / 16); i++) acc = add(acc, mix16(s, 16 * i, 16 * (i - 8) + 3));
  acc = add(acc, mix16(s, n - 16, 136 - 17));
  return avalanche(acc);
}

function accumulate512(acc: bigint[], s: Uint8Array, i: number, si: number): void {
  for (let k = 0; k < 8; k++) {
    const data = read64(s, i + 8 * k);
    const key = data ^ read64(secret, si + 8 * k);
    acc[k ^ 1] = add(acc[k ^ 1] as bigint, data);
    acc[k] = add(acc[k] as bigint, (key & mask32) * (key >> 32n));
  }
}

function scramble(acc: bigint[]): void {
  for (let k = 0; k < 8; k++) {
    const key = read64(secret, secretLength - stripeLength + 8 * k);
    acc[k] = mul(xorshift(acc[k] as bigint, 47n) ^ key, prime32_1);
  }
}

function hashLong(s: Uint8Array): bigint {
  const n = s.length;
  const acc = [
    prime32_3,
    prime64_1,
    prime64_2,
    prime64_3,
    prime64_4,
    prime32_2,
    prime64_5,
    prime32_1,
  ];
  const stripesPerBlock = (secretLength - stripeLength) / 8;
  const blockLength = stripeLength * stripesPerBlock;
  const blocks = Math.floor((n - 1) / blockLength);
  for (let b = 0; b < blocks; b++) {
    for (let st = 0; st < stripesPerBlock; st++) {
      accumulate512(acc, s, b * blockLength + st * stripeLength, st * 8);
    }
    scramble(acc);
  }
  const stripes = Math.floor((n - 1 - blockLength * blocks) / stripeLength);
  for (let st = 0; st < stripes; st++) {
    accumulate512(acc, s, blocks * blockLength + st * stripeLength, st * 8);
  }
  accumulate512(acc, s, n - stripeLength, secretLength - stripeLength - 7);
  let result = mul(BigInt(n), prime64_1);
  for (let k = 0; k < 4; k++) {
    const si = 11 + 16 * k;
    result = add(
      result,
      mul128Fold64(
        (acc[2 * k] as bigint) ^ read64(secret, si),
        (acc[2 * k + 1] as bigint) ^ read64(secret, si + 8),
      ),
    );
  }
  return avalanche(result);
}

/** XXH3-64 of the bytes, seed 0. */
export function xxh3Bytes(s: Uint8Array): bigint {
  const n = s.length;
  if (n === 0) return xxh64Avalanche(read64(secret, 56) ^ read64(secret, 64));
  if (n <= 3) return hash1to3(s);
  if (n <= 8) return hash4to8(s);
  if (n <= 16) return hash9to16(s);
  if (n <= 128) return hash17to128(s);
  if (n <= 240) return hash129to240(s);
  return hashLong(s);
}

const encoder = new TextEncoder();

/** XXH3-64 of a string's UTF-8 bytes, seed 0: a mount path's instance ID. */
export function xxh3(s: string): bigint {
  return xxh3Bytes(encoder.encode(s));
}
