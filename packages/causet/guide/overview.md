The causet guide's TypeScript examples for its overview page, run by the
package's doc-test runner (`pnpm --filter causet doctest`). The guide's
pages are in their own repository and show each block here by the name
above it.

<!-- snippet: checkout -->
```ts
import assert from "node:assert/strict";
import { open } from "causet/guide";

const shop = open();
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price: 4 });
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
assert.equal(shop.store.state.payments.pending.size, 1); // sent, not answered yet
shop.store.drainEvents(16); // the gateway's answer runs
assert.deepEqual(shop.store.state.payments.paid, [4]);
```

<!-- snippet: reducer -->
```ts,ignore
import { component } from "causet";
import { type Gateway, type PaymentsState, paymentsAction, paymentsEffect } from "causet/guide";

export const payments = component<PaymentsState, Gateway>()({
  name: "payments",
  actions: paymentsAction,
  effects: paymentsEffect,
  reduce(ctx, action) {
    switch (action.kind) {
      case "payments.charge": {
        const request = ctx.newRequest();
        ctx.update((s) => ({ ...s, pending: s.pending.add(request, action.amount) }));
        ctx.emitEffect({ kind: "payments.charge", request, amount: action.amount });
        break;
      }
      case "payments.settled": {
        const s = ctx.state;
        // A duplicate, or an answer after a timeout, finds nothing: it is stale.
        const taken = s.pending.take(action.request);
        if (taken === undefined) return;
        const [amount, pending] = taken;
        ctx.set(
          action.approved
            ? { ...s, pending, paid: [...s.paid, amount] }
            : { ...s, pending, declined: [...s.declined, amount] },
        );
        break;
      }
    }
  },
});
```

<!-- snippet: deliver-out-of-order -->
```ts
import assert from "node:assert/strict";
import { ManualClock, rootPath } from "causet";
import { approveUpTo, charged, empty, payments } from "causet/guide";
import { Node } from "causet/test";

const node = Node.create("shop", payments, {
  state: empty.payments,
  services: approveUpTo(100),
  session: 1,
  clock: new ManualClock(0),
});
const m = node.mount(rootPath(payments));
node.dispatch(m, { kind: "payments.charge", amount: 30 });
node.dispatch(m, { kind: "payments.charge", amount: 200 });

// The second answer arrives first; each still settles its own charge.
assert.ok(node.deliverWhere(charged, (c) => !c.approved));
assert.deepEqual(node.state.declined, [200]);
node.deliverNext();
assert.deepEqual(node.state.paid, [30]);
```

## Find bugs automatically

<!-- snippet: find-bug -->
```ts
import assert from "node:assert/strict";
import { ManualClock, rootPath } from "causet";
import { type Gateway, empty, payments } from "causet/guide";
import { check, Node, replay, type Rng, search } from "causet/test";

function spending(rng: Rng, forgets: boolean): void {
  let remaining = 100;
  const gateway: Gateway = {
    charge(request, amount, reply) {
      const approved = amount <= remaining;
      // The planted bug: earlier approvals are forgotten.
      if (approved && !forgets) remaining -= amount;
      assert.ok(reply.trySend({ kind: "payments.charged", request, approved }).ok);
    },
  };
  const node = Node.create("shop", payments, {
    state: empty.payments,
    services: gateway,
    session: 1,
    clock: new ManualClock(0),
  }).check("paid within budget", (s) =>
    s.paid.reduce((sum, amount) => sum + amount, 0) <= 100 ? undefined : "overspent",
  );
  const mount = node.mount(rootPath(payments));
  while (rng.more()) {
    if (rng.chance(1, 2)) {
      node.dispatch(mount, { kind: "payments.charge", amount: rng.between(1, 100) });
    } else {
      node.deliverNext();
    }
  }
  while (node.deliverNext()) {}
}

check((rng) => spending(rng, false)); // The fixed gateway passes.
const found = search({}, (rng) => spending(rng, true));
assert.ok(found);
assert.equal(found.key, 'node shop: invariant "paid within budget"');
assert.ok(found.choices.length < found.original);
console.log(
  `seed ${found.seed}: ${found.key}\nshrunk ${found.original} choices to ${found.choices.length}\nchoices [${found.choices.join(", ")}]`,
);
// Replay must reproduce the planted failure.
assert.throws(() => replay(found.choices, (rng) => spending(rng, true)), /paid within budget/);
```
