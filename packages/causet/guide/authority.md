The causet guide's TypeScript examples for its authority page, run by the
package's doc-test runner (`pnpm --filter causet doctest`). The guide's
pages are in their own repository and show each block here by the name
above it.

<!-- snippet: harness -->
```ts
import assert from "node:assert/strict";
import { Harness } from "causet";
import { empty, payments } from "causet/guide";

const harness = new Harness();
const { state, emissions } = harness.reduce(payments, empty.payments, {
  kind: "payments.charge",
  amount: 30,
});

// It remembered the request, then emitted the Effect that carries it.
const [entry] = state.pending.entries();
assert.ok(entry !== undefined);
const [request, amount] = entry;
assert.equal(amount, 30);
assert.deepEqual(emissions, [
  { kind: "effect", effect: { kind: "payments.charge", request, amount: 30 } },
]);
```

<!-- snippet: state-after-emit -->
```ts
import assert from "node:assert/strict";
import { component, Harness } from "causet";
import { type CartState, cartAction, cartOutput, empty } from "causet/guide";

const late = component<CartState>()({
  name: "late",
  actions: cartAction,
  outputs: cartOutput,
  reduce(ctx) {
    ctx.emitOutput({ kind: "cart.checked_out", total: 0 });
    ctx.set({ items: [], total: 0 });
  },
});

const reduce = () => new Harness().reduce(late, empty.cart, { kind: "cart.checkout" });
assert.throws(reduce, { message: "causet: set after the reducer started emitting" });
```

<!-- snippet: emit-own-action -->
```ts,compile_fail
import { component } from "causet";
import { type CartState, cartAction } from "causet/guide";

export const wrong = component<CartState>()({
  name: "wrong",
  actions: cartAction,
  // error: Type '"payments.charge"' is not assignable to type '"cart.add" | "cart.checkout"'.
  reduce: (ctx) => ctx.emitAction({ kind: "payments.charge", amount: 1 }),
});
```

<!-- snippet: is-enabled -->
```ts
import assert from "node:assert/strict";
import { Harness } from "causet";
import { cart, empty } from "causet/guide";

assert.ok(!new Harness().isEnabled(cart, empty.cart, { kind: "cart.checkout" }));
```

<!-- snippet: handler-reads-state -->
```ts,compile_fail
import type { EffectCtx } from "causet";
import {
  empty,
  type Gateway,
  type PaymentsAction,
  type PaymentsEffect,
  type PaymentsState,
} from "causet/guide";

type Context = EffectCtx<PaymentsState, Gateway, PaymentsAction, PaymentsEffect, never>;

export function handle(ctx: Context): void {
  // error: Property 'set' does not exist: handlers read State; only reducers change it
  ctx.set(empty.payments);
}
```

<!-- snippet: port-emits-actions -->
```ts,compile_fail
import type { Port } from "causet";
import type { Charged, PaymentsAction, PaymentsState } from "causet/guide";

export function adapt(event: Charged, port: Port<PaymentsAction, PaymentsState>): void {
  // error: Property 'emitEffect' does not exist on type 'Port<PaymentsAction, PaymentsState>'
  port.emitEffect({ kind: "payments.charge", request: event.request, amount: 1 });
}
```

<!-- snippet: dispatch-from-outside -->
```ts
import assert from "node:assert/strict";
import { open } from "causet/guide";

const shop = open();
const result = shop.store.dispatchTo(shop.payments, { kind: "payments.charge", amount: 7 });
assert.deepEqual(result, { ok: true, outcome: "executed" });
```
