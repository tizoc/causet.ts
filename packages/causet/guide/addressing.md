The causet guide's TypeScript examples for its addressing page, run by the
package's doc-test runner (`pnpm --filter causet doctest`). The guide's
pages are in their own repository and show each block here by the name
above it.

<!-- snippet: resolve-mount -->
```ts
import assert from "node:assert/strict";
import { type Mount, rootPath } from "causet";
import { type cart, cartSlot, protocol, shopRoot } from "causet/guide";

const proto = protocol();
const cartMount: Mount<typeof cart> = proto.resolveOrThrow(rootPath(shopRoot).child(cartSlot));
assert.equal(proto.pathOf(cartMount), "/cart");
// A Mount<typeof cart> accepts only cart Actions: the type comes from the slot.
```

<!-- snippet: foreign-mount -->
```ts
import assert from "node:assert/strict";
import { rootPath } from "causet";
import { cartSlot, open, protocol, shopRoot } from "causet/guide";

const shop = open();
const elsewhere = protocol(); // frozen separately: another Protocol
const foreign = elsewhere.resolveOrThrow(rootPath(shopRoot).child(cartSlot));
const refused = shop.store.dispatchTo(foreign, { kind: "cart.checkout" });
assert.deepEqual(refused, { ok: false, error: { kind: "foreignMount" } });
```

<!-- snippet: pair -->
```ts
import assert from "node:assert/strict";
import { child, component, field, message, optionalLens, rootPath, Store } from "causet";

type Inc = { readonly kind: "counter.inc" };
const inc = message<Inc>("counter.action");

/** A reusable leaf, mounted twice below. */
const counter = component<number>()({
  name: "counter",
  actions: inc,
  reduce(ctx) {
    ctx.update((n) => n + 1);
  },
});

interface PairState {
  readonly open: boolean;
  readonly left: number;
  /** Absent until created: an optional lens. */
  readonly right: number | undefined;
  readonly leftRefused: number;
}

const left = child<PairState>()("left", counter);
const right = child<PairState>()("right", counter);

type PairAction =
  | { readonly kind: "pair.open" }
  | { readonly kind: "pair.add_right" }
  | { readonly kind: "pair.bump" };
const pairAction = message<PairAction>("pair.action");

/**
 * The parent's guard on `left`: whatever the route, nothing reaches the left
 * counter while the pair is closed.
 */
const onlyWhenOpen = (parent: PairState): boolean => parent.open;

const pair = component<PairState>()({
  name: "pair",
  actions: pairAction,
  reduce(ctx, action) {
    switch (action.kind) {
      case "pair.open":
        ctx.update((s) => ({ ...s, open: true }));
        break;
      case "pair.add_right":
        ctx.update((s) => ({ ...s, right: 0 }));
        break;
      case "pair.bump":
        // Inline: runs now, and the parent learns the outcome.
        if (ctx.reduceChild(left, { kind: "counter.inc" }) === "refused") {
          ctx.update((s) => ({ ...s, leftRefused: s.leftRefused + 1 }));
        }
        // Queued: runs after this reducer, as its own execution.
        ctx.toChild(right, { kind: "counter.inc" });
        break;
    }
  },
  register(r) {
    r.child(left, { lens: field("left"), guard: onlyWhenOpen });
    r.child(right, {
      lens: optionalLens(
        (s) => s.right,
        (s, n) => ({ ...s, right: n }),
      ),
    });
  },
});

const state: PairState = { open: false, left: 0, right: undefined, leftRefused: 0 };
const { store } = Store.startOrThrow(pair, { state, services: undefined });
const pairMount = store.mountOrThrow(rootPath(pair));
const leftMount = store.mountOrThrow(rootPath(pair).child(left));
const rightMount = store.mountOrThrow(rootPath(pair).child(right));

// Closed, and no right counter yet: both calls are refused.
store.dispatchOrThrow(pairMount, { kind: "pair.bump" });
const s = store.state;
assert.deepEqual([s.left, s.right, s.leftRefused], [0, undefined, 1]);
// The guard holds on every route, not only through the parent's reducer.
assert.deepEqual(store.dispatchTo(leftMount, { kind: "counter.inc" }), {
  ok: true,
  outcome: "disabled",
});

for (const kind of ["pair.open", "pair.add_right", "pair.bump"] as const) {
  store.dispatchOrThrow(pairMount, { kind });
}
store.dispatchOrThrow(rightMount, { kind: "counter.inc" });
assert.deepEqual([store.state.left, store.state.right], [1, 2]);

// One component, two mounts, two identities.
assert.equal(store.protocol.pathOf(leftMount), "/left");
assert.notEqual(store.protocol.instanceOf(leftMount), store.protocol.instanceOf(rightMount));
```

<!-- snippet: duplicate-answer -->
```ts
import assert from "node:assert/strict";
import { charged, open } from "causet/guide";

const shop = open();
shop.store.dispatchOrThrow(shop.payments, { kind: "payments.charge", amount: 5 });
const [entry] = shop.store.state.payments.pending.entries();
assert.ok(entry);
const [request] = entry;

// A duplicate answer arrives from outside, for the same request.
const duplicate = { kind: "payments.charged", request, approved: true } as const;
assert.deepEqual(shop.sink.trySendTo(shop.payments, charged, duplicate), { ok: true });
shop.store.drainEvents(16);
// The gateway's answer and the duplicate both ran; only the first matched.
assert.deepEqual(shop.store.state.payments.paid, [5]);
```

<!-- snippet: send-unadapted -->
```ts
import assert from "node:assert/strict";
import { RequestId } from "causet";
import { type Charged, charged, open } from "causet/guide";

const shop = open();
const request = new RequestId(shop.store.session, 1, 0);
const answer: Charged = { kind: "payments.charged", request, approved: true };
// The cart adapts no Charged: the send is refused, and the Event handed back.
assert.deepEqual(shop.sink.trySendTo(shop.cart, charged, answer), {
  ok: false,
  error: { kind: "unregistered", event: answer },
});
```

<!-- snippet: wallet -->
```ts
import assert from "node:assert/strict";
import { child, component, field, message, rootPath, Store } from "causet";

interface SenderState {
  readonly sent: readonly number[];
  readonly refused: readonly number[];
}

/** `affordable` is context: the parent read it, the child cannot. */
type Send = { readonly kind: "sender.send"; readonly amount: number; readonly affordable: boolean };
const send = message<Send>("sender.action");

type Spent = { readonly kind: "sender.spent"; readonly amount: number };
const spent = message<Spent>("sender.output");

/** Pays out; the balance it must not exceed is kept by its parent. */
const sender = component<SenderState>()({
  name: "sender",
  actions: send,
  outputs: spent,
  reduce(ctx, { amount, affordable }) {
    if (!affordable) {
      ctx.update((s) => ({ ...s, refused: [...s.refused, amount] }));
      return;
    }
    ctx.update((s) => ({ ...s, sent: [...s.sent, amount] }));
    ctx.emitOutput({ kind: "sender.spent", amount });
  },
});

interface WalletState {
  readonly balance: number;
  readonly sender: SenderState;
}

type WalletAction =
  | { readonly kind: "wallet.pay"; readonly amount: number }
  | { readonly kind: "wallet.debit"; readonly amount: number };
const walletAction = message<WalletAction>("wallet.action");

const senderSlot = child<WalletState>()("sender", sender);

const wallet = component<WalletState>()({
  name: "wallet",
  actions: walletAction,
  reduce(ctx, action) {
    switch (action.kind) {
      case "wallet.pay": {
        // The parent reads what the child cannot, and passes it on.
        const affordable = ctx.state.balance >= action.amount;
        ctx.reduceChild(senderSlot, { kind: "sender.send", amount: action.amount, affordable });
        break;
      }
      case "wallet.debit":
        ctx.update((s) => ({ ...s, balance: s.balance - action.amount }));
        break;
    }
  },
  register(r) {
    r.child(senderSlot, {
      lens: field("sender"),
      // The child's request, as the parent's Action.
      onOutput: ({ amount }, port) => port.emitAction({ kind: "wallet.debit", amount }),
    });
  },
});

const state: WalletState = { balance: 10, sender: { sent: [], refused: [] } };
const { store } = Store.startOrThrow(wallet, { state, services: undefined });
const mount = store.mountOrThrow(rootPath(wallet));

store.dispatchOrThrow(mount, { kind: "wallet.pay", amount: 7 });
store.dispatchOrThrow(mount, { kind: "wallet.pay", amount: 7 }); // 3 left
assert.deepEqual(store.state.sender.sent, [7]);
assert.deepEqual(store.state.sender.refused, [7]);
assert.equal(store.state.balance, 3);
```
