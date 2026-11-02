// The example application the guide's examples run: a shop whose cart
// checks out through a payment component. Every piece of causet appears
// once. It is the guide's, not a stable API: it changes as the guide does.
//
//   /            shopRoot   root: State is the whole shop State, Service the whole Services
//   /cart        cart       no Effects; reports CheckedOut to its parent as an Output
//   /payments    payments   charges through the gateway Service, answered by a Charged Event
//
// A checkout flows through every category:
//
//   Checkout -> cart reducer -> Output CheckedOut
//     -> shopRoot's lowerer -> Pay -> shopRoot reducer -> toChild payments Charge
//     -> payments reducer -> Effect Charge -> gateway -> Event Charged
//     -> drainEvents -> payments adapter -> Settled -> payments reducer

import type { Reply, Sink } from "../bus.ts";
import type { Clock } from "../clock.ts";
import { child, component, field, rootPath } from "../component.ts";
import type { RequestId } from "../ids.ts";
import { message } from "../message.ts";
import { Pending } from "../pending.ts";
import { type Mount, Registry } from "../protocol.ts";
import { Store } from "../store.ts";

// ---------------------------------------------------------------------------
// Cart: a leaf with no Effects.

/** The items in the cart and their total: the cart's State. */
export interface CartState {
  readonly items: readonly string[];
  readonly total: number;
}

/** Adding an item and checking out: the cart's Actions. */
export type CartAction =
  | { readonly kind: "cart.add"; readonly item: string; readonly price: number }
  | { readonly kind: "cart.checkout" };

export const cartAction = message<CartAction>("cart.action");

/** What the cart reports to its parent: a checkout and its total. */
export type CartOutput = { readonly kind: "cart.checked_out"; readonly total: number };

export const cartOutput = message<CartOutput>("cart.output");

/** Collects items; reports a checkout to its parent. */
export const cart = component<CartState>()({
  name: "cart",
  actions: cartAction,
  outputs: cartOutput,
  // A checkout of an empty cart is refused.
  isEnabled: (state, action) => action.kind !== "cart.checkout" || state.items.length > 0,
  reduce(ctx, action) {
    switch (action.kind) {
      case "cart.add":
        ctx.update((c) => ({ items: [...c.items, action.item], total: c.total + action.price }));
        break;
      case "cart.checkout": {
        const total = ctx.state.total;
        ctx.set({ items: [], total: 0 });
        ctx.emitOutput({ kind: "cart.checked_out", total });
        break;
      }
    }
  },
});

// ---------------------------------------------------------------------------
// Payments: Effects, a Service and an Event.

/** Every charge, by where it stands: the payments' State. */
export interface PaymentsState {
  /**
   * Charges sent and not answered yet, by request: the first answer to each
   * takes it, and any after it is stale.
   */
  readonly pending: Pending<number>;
  /** Amounts the gateway approved, in the order their answers arrived. */
  readonly paid: readonly number[];
  /** Amounts the gateway declined, in the same order. */
  readonly declined: readonly number[];
}

/** Starting a charge and settling one: the payments' Actions. */
export type PaymentsAction =
  | { readonly kind: "payments.charge"; readonly amount: number }
  | { readonly kind: "payments.settled"; readonly request: RequestId; readonly approved: boolean };

export const paymentsAction = message<PaymentsAction>("payments.action");

/** The command the reducer gives the gateway: the payments' Effect. */
export type PaymentsEffect = {
  readonly kind: "payments.charge";
  readonly request: RequestId;
  readonly amount: number;
};

export const paymentsEffect = message<PaymentsEffect>("payments.effect");

/** The gateway's answer, published through the Event bus. */
export interface Charged {
  readonly kind: "payments.charged";
  /** The charge answered, as the Effect named it. */
  readonly request: RequestId;
  /** Whether the charge went through. */
  readonly approved: boolean;
}

export const charged = message<Charged>("payments.charged");

/** The payments capability: anything that can charge and answer later. */
export interface Gateway {
  /** Charges `amount` and answers with a `Charged` for `request` through `reply`, now or later. */
  charge(request: RequestId, amount: number, reply: Reply<Charged>): void;
}

/**
 * Approves charges up to a limit, answering at once, during the Store's
 * run. A real gateway would answer later, from an I/O callback, through the
 * same reply.
 */
export function approveUpTo(limit: number): Gateway {
  return {
    charge(request, amount, reply) {
      const sent = reply.trySend({ kind: "payments.charged", request, approved: amount <= limit });
      if (!sent.ok) throw new Error("the Store lane is never full");
    },
  };
}

/** Charges through the gateway and records what was paid. */
export const payments = component<PaymentsState, Gateway>()({
  name: "payments",
  actions: paymentsAction,
  effects: paymentsEffect,
  reduce(ctx, action) {
    switch (action.kind) {
      case "payments.charge": {
        // Made during mutation, so it can be both remembered and sent.
        const request = ctx.newRequest();
        ctx.update((s) => ({ ...s, pending: s.pending.add(request, action.amount) }));
        ctx.emitEffect({ kind: "payments.charge", request, amount: action.amount });
        break;
      }
      case "payments.settled": {
        const s = ctx.state;
        // An answer to no pending request is stale: ignored.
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
  handle(ctx, effect) {
    const reply = ctx.reply(charged);
    ctx.service.charge(effect.request, effect.amount, reply);
  },
  register(r) {
    r.event(charged, (ev, port) => {
      port.emitAction({ kind: "payments.settled", request: ev.request, approved: ev.approved });
    });
  },
});

// ---------------------------------------------------------------------------
// Shop: the root.

/** The whole shop's State. */
export interface ShopState {
  readonly cart: CartState;
  readonly payments: PaymentsState;
  readonly orders: number;
}

/** The whole shop's Services. */
export interface ShopServices {
  readonly gateway: Gateway;
}

/** Paying for a checkout: the root's Action. */
export type ShopAction = { readonly kind: "shop.pay"; readonly total: number };

export const shopAction = message<ShopAction>("shop.action");

export const cartSlot = child<ShopState>()("cart", cart);
export const paymentsSlot = child<ShopState>()("payments", payments);

/** The root; its State is the whole application's. */
export const shopRoot = component<ShopState, ShopServices>()({
  name: "shop",
  actions: shopAction,
  reduce(ctx, action) {
    ctx.update((s) => ({ ...s, orders: s.orders + 1 }));
    ctx.toChild(paymentsSlot, { kind: "payments.charge", amount: action.total });
  },
  register(r) {
    r.child(cartSlot, {
      lens: field("cart"),
      // The parent decides what a child's Output means.
      onOutput: (output, port) => port.emitAction({ kind: "shop.pay", total: output.total }),
    });
    r.child(paymentsSlot, { lens: field("payments"), service: (svc) => svc.gateway });
  },
});

/** An empty shop. */
export const empty: ShopState = {
  cart: { items: [], total: 0 },
  payments: { pending: Pending.empty(), paid: [], declined: [] },
  orders: 0,
};

/** The frozen Protocol: built once, shared by every Store of the shop. */
export function protocol() {
  const registry = new Registry<ShopState, ShopServices>();
  registry.root(shopRoot);
  return registry.freezeOrThrow();
}

/** A running shop: its Store, the bus's sending side and its two mounts. */
export interface Shop {
  readonly store: Store<ShopState, ShopServices>;
  readonly sink: Sink;
  readonly cart: Mount<typeof cart>;
  readonly payments: Mount<typeof payments>;
}

/** A shop whose gateway approves charges up to 100. */
export function open(options: { readonly clock?: Clock } = {}): Shop {
  const { store, sink } = Store.startOrThrow(shopRoot, {
    state: empty,
    services: { gateway: approveUpTo(100) },
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  const root = rootPath(shopRoot);
  return {
    store,
    sink,
    cart: store.mountOrThrow(root.child(cartSlot)),
    payments: store.mountOrThrow(root.child(paymentsSlot)),
  };
}
