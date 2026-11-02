# P2P node

A host for the [reusable P2P component](../p2p/README.md), with fetching and
serving consumers. It demonstrates parent-owned admission policy, request
routes and reply tokens without putting application policy into P2P.

Read [`src/node.ts`](src/node.ts) for the root and its child binding,
then the contract tests and generated simulation in `test/`.
The simulation is split into [simulation/network.ts](test/simulation/network.ts),
[simulation/checks.ts](test/simulation/checks.ts), and [generated-runs.ts](test/generated-runs.ts).

From the repository root:

```sh
pnpm --filter p2p-node exec node --test test/contracts.test.ts
pnpm --filter p2p-node test
```

The full suite generates two to four nodes, changes policy, loses and
delays replies, disconnects and reconnects peers, and checks identities
and eventual outcomes. Success is a passing test suite; no server remains
running. The transport and server Services are simulated.
