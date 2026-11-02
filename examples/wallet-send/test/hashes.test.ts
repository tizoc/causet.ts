// The example's hashes are the Rust port's, bit for bit: UTXO commitments
// (FNV-1a) and the ledger's Merkle tree, checked against values the Rust
// port prints. A generated run then makes the same roots, so a seed's world
// is the same on both.

import assert from "node:assert/strict";
import { test } from "node:test";
import { baseUtxo, commitment, Ledger, verify } from "../src/index.ts";

test("commitments are the Rust port's", () => {
  assert.equal(commitment(baseUtxo(1, 10, 1)), 6472173859678705262n);
  assert.equal(commitment(baseUtxo(3, 123456789012, 99999)), 15384798193039078310n);
});

test("ledger roots and proofs are the Rust port's", () => {
  const ledger = new Ledger();
  assert.equal(ledger.root(), 1900806401071854457n);
  const second = baseUtxo(3, 123456789012, 99999);
  ledger.set(0, baseUtxo(1, 10, 1));
  ledger.set(5, second);
  assert.equal(ledger.root(), 12603554976593491877n);
  const proof = ledger.prove(5);
  assert.deepEqual(proof, [
    2180093249384351820n,
    12651235397221999244n,
    3981309883025690400n,
    263602621464164638n,
    13894718649047864376n,
    13949141898179372789n,
    13315549772307617331n,
    867083054953558709n,
  ]);
  assert.ok(verify(ledger.root(), 5, commitment(second), proof));
  assert.ok(!verify(ledger.root(), 4, commitment(second), proof));
  assert.ok(!verify(ledger.root(), 5, undefined, proof));
});
