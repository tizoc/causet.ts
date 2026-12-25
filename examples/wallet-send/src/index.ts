// A wallet send on a light node, on causet: two real workflows, larger than
// the guide's shop.
//
// A send selects its inputs through bounded pages of persisted and mempool
// UTXOs, pins each attempt to a snapshot so stale results are inert, asks
// for hydration when the node lacks data, retries, can be cancelled, and
// proves the transaction asynchronously, with at most one send per owner.
// The light node does not hold the ledger: hydration asks full peers for
// some of its leaves, with Merkle proofs, over the network, and stores what
// they prove (partial-ledger sync).
//
// - `state.ts`: wallet send's lifecycle State and its transitions.
// - `wallet-send.ts`: the component, with the I/O of its lifecycle: pages,
//   proofs and their deadlines. What it needs to know of the rest of the
//   node it is told as facts; what it asks of it leaves as Outputs.
// - `partial-ledger.ts`: the probe lifecycle and wallet-spend hydration.
// - `peers.ts`: the network layer: connections, request IDs, timeouts.
// - `node.ts`: the root, holding the rest of the node (RPC requests, the
//   chain's root, the mempool), computing what its children are told of it,
//   lowering their Outputs, and answering RPCs.
// - `full-peer.ts`: a full peer, a node of its own, honest or faulty.
// - `ledger.ts`: the ledger as a Merkle tree, and the probe's messages.
// - `mempool.ts` and `domain.ts`: the mempool and the domain values.
//
// The tests check wallet send's transitions (`test/transitions.test.ts`)
// and the probe lifecycle's (`test/probe-lifecycle.test.ts`), then run a
// light node and up to three full peers on a simulated network, with lying,
// slow and restarting peers, late answers and restarts, and checks across
// the nodes (`test/generated.test.ts`, its world in `test/sim.ts`).
//
// Every answer a send waits for (a page, a proof, a hydration) has a
// deadline (`ANSWER_TIMEOUT`): a send whose answer is lost gives up and is
// answered, and an answer that comes later changes nothing. One limitation
// is deliberate: the owner is released once its transaction is queued,
// before the mempool admits it.

export * from "./domain.ts";
export * from "./full-peer.ts";
export * from "./ledger.ts";
export * from "./mempool.ts";
export * from "./node.ts";
export * from "./partial-ledger.ts";
export * from "./peers.ts";
export * from "./state.ts";
export * from "./wallet-send.ts";
