// Start here: one checkout, then the same Payments component in a simulation.
import assert from "node:assert/strict";
import { ManualClock, rootPath } from "causet";
import { approveUpTo, charged, empty, open, payments } from "causet/guide";
import { Node } from "causet/test";

const shop = open();
let signalled = false;
// A host integration would schedule its driver here.
const registered = shop.store.readiness().subscribe(() => {
  signalled = true;
});
assert.ok(registered.ok);
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price: 4 });
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
assert.equal(shop.store.state.payments.pending.size, 1);
assert.ok(signalled);
assert.deepEqual(shop.store.state.payments.paid, []);
console.log(
  `before delivery: pending=${shop.store.state.payments.pending.size}, paid=${JSON.stringify(shop.store.state.payments.paid)}`,
);
assert.deepEqual(shop.store.drainEvents(16), { ok: true, delivered: 1 });
assert.equal(shop.store.state.payments.pending.size, 0);
assert.deepEqual(shop.store.state.payments.paid, [4]);
console.log(
  `after delivery: pending=${shop.store.state.payments.pending.size}, paid=${JSON.stringify(shop.store.state.payments.paid)}`,
);
registered.subscription.cancel();
shop.store.close();

// The same component, with replies held until the test chooses their order.
const node = Node.create("payments", payments, {
  state: empty.payments,
  services: approveUpTo(100),
  session: 1,
  clock: new ManualClock(0),
});
const mount = node.mount(rootPath(payments));
node.dispatch(mount, { kind: "payments.charge", amount: 30 });
node.dispatch(mount, { kind: "payments.charge", amount: 200 });
assert.ok(node.deliverWhere(charged, (answer) => !answer.approved));
assert.deepEqual(node.state.declined, [200]);
node.deliverNext();
assert.deepEqual(node.state.paid, [30]);
assert.equal(node.state.pending.size, 0);
console.log(
  `simulation: declined=${JSON.stringify(node.state.declined)}, paid=${JSON.stringify(node.state.paid)}`,
);
