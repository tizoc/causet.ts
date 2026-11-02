// BLAKE3 against the reference's vectors, shared with the OCaml port: whole
// inputs, the same inputs in pieces, and integers and floats written at
// every offset of a block.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Blake3, blake3, toHex } from "../src/blake3.ts";

const vectors = readFileSync(new URL("./blake3_vectors.txt", import.meta.url), "utf8")
  .trim()
  .split("\n")
  .map((line) => {
    const [, len, hex] = line.split(" ");
    return { len: Number(len), hex: hex ?? "" };
  });

// The reference's test input: byte i is i mod 251.
const input = (len: number) => Uint8Array.from({ length: len }, (_, i) => i % 251);
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function int64Le(n: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, BigInt(n), true);
  return b;
}

function float64Le(x: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, x, true);
  return b;
}

const u64Prefix = (digest: Uint8Array) => new DataView(digest.buffer).getBigUint64(0, true);

test("BLAKE3 matches the reference", () => {
  assert.equal(vectors.length, 29);
  for (const { len, hex } of vectors) assert.equal(toHex(blake3(input(len))), hex, `${len}`);
});

test("BLAKE3 hashes pieces as one", () => {
  const h = new Blake3();
  for (const { len, hex } of vectors) {
    const bytes = input(len);
    for (const step of [1, 5, 7]) {
      for (let off = 0, k = 0; off < len; k++) {
        const n = Math.min(len - off, 1 + ((k * step) % 23));
        if (n === 1) h.addByte(bytes[off] as number);
        else h.addBytes(bytes, off, n);
        off += n;
      }
      assert.equal(toHex(h.digest()), hex, `${len} in pieces of ${step}`);
    }
  }
  for (let prefix = 0; prefix <= 140; prefix++) {
    const n = prefix * 7919 - 1_000_000;
    const pad = "p".repeat(prefix);
    h.addAscii(pad);
    h.addInt64(n);
    h.addAscii(pad);
    const expected = blake3(concat(ascii(pad), int64Le(n), ascii(pad)));
    assert.equal(toHex(h.digest()), toHex(expected), `int after ${prefix} bytes`);
    h.addAscii(pad);
    h.addFloat64(n);
    const words = h.digestWords();
    const prefix64 =
      (BigInt((words[1] as number) >>> 0) << 32n) | BigInt((words[0] as number) >>> 0);
    assert.equal(prefix64, u64Prefix(blake3(concat(ascii(pad), float64Le(n)))), "u64 prefix");
    h.addAscii(pad);
    h.addBigInt64(BigInt(n));
    assert.equal(toHex(h.digest()), toHex(blake3(concat(ascii(pad), int64Le(n)))), "bigint");
  }
});

// A range outside the input is refused before anything is read.
test("BLAKE3 refuses a range outside the input", () => {
  const a = ascii("a");
  for (const [off, len] of [
    [2, 1],
    [1, 1],
    [-1, 1],
    [0, 2],
    [0, -1],
    [Number.MAX_SAFE_INTEGER, 1],
  ] as const) {
    assert.throws(() => new Blake3().addBytes(a, off, len), RangeError, `off ${off}, len ${len}`);
  }
  const h = new Blake3();
  h.addBytes(ascii("abc"), 1, 1);
  h.addBytes(ascii("abc"), 3, 0);
  assert.equal(toHex(h.digest()), toHex(blake3(ascii("b"))), "a range inside is taken");
});
