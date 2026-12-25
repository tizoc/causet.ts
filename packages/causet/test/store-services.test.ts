// A host uses and changes its Services between root inputs, through
// `store.services` (the Rust port's tests/store_services.rs, whose
// `services_mut` this port needs no form of).

import assert from "node:assert/strict";
import { test } from "node:test";
import { component, message, rootPath, Store } from "../src/index.ts";

type AppAction =
  | { readonly kind: "app.add"; readonly n: number }
  | { readonly kind: "app.send" }
  | { readonly kind: "app.boom" };

class Outbox {
  ready = false;
  sent = 0;
  #requests: readonly number[] | undefined = [1, 2];
  /** What the host takes out once. */
  takeRequests(): readonly number[] | undefined {
    const requests = this.#requests;
    this.#requests = undefined;
    return requests;
  }
}

const app = component<number, Outbox>()({
  name: "app",
  actions: message<AppAction>("app.action"),
  effects: message<{ readonly kind: "app.effect" }>("app.effect"),
  reduce(ctx, action) {
    if (action.kind === "app.add") ctx.update((n) => n + action.n);
    else if (action.kind === "app.send") ctx.emitEffect({ kind: "app.effect" });
    else throw new Error("boom");
  },
  handle({ service }) {
    if (service.ready) service.sent++;
  },
});

function fixture() {
  const { store } = Store.startOrThrow(app, { state: 0, services: new Outbox() });
  return { store, mount: store.mountOrThrow(rootPath(app)) };
}

test("a host changes its Services between root inputs", () => {
  const { store, mount } = fixture();
  for (const n of store.services.takeRequests() ?? []) {
    store.dispatchOrThrow(mount, { kind: "app.add", n });
  }
  assert.equal(store.state, 3);
  store.dispatchOrThrow(mount, { kind: "app.send" });
  assert.equal(store.services.sent, 0);
  store.services.ready = true;
  store.dispatchOrThrow(mount, { kind: "app.send" });
  assert.equal(store.services.sent, 1, "the handler sees the change");
});

test("a faulted Store's Services can still be shut down", () => {
  const { store, mount } = fixture();
  assert.ok(!store.dispatchTo(mount, { kind: "app.boom" }).ok);
  assert.deepEqual(store.services.takeRequests(), [1, 2]);
});
