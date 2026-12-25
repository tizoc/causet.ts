# Wallet send on a light node

A larger reference application combining bounded input discovery,
snapshot-pinned requests, retries, cancellation, proving and hydration.
It is useful after the shop and P2P examples.

Read in this order:

1. [`src/state.ts`](src/state.ts): the send lifecycle and its transition helpers.
2. [`src/wallet-send.ts`](src/wallet-send.ts): the component, its
   facts, its I/O and its ordered emissions.
3. [`src/node.ts`](src/node.ts): the facts, guards and Outputs that connect the children.
4. `test/`: focused transitions, deadlines, probe lifecycle, then the
   simulated world and generated scenarios.

From the repository root:

```sh
pnpm --filter wallet-send exec node --test test/transitions.test.ts
pnpm --filter wallet-send test
```

The generated scenarios run a light node and up to three full peers,
including faulty, late and restarting peers. Ledger data and Services are
modelled for the example; it does not connect to a blockchain or run a real
prover. Success is a passing test suite.
