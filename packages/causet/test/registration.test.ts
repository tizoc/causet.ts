// Registration runs to completion: a component's `register` declares its
// children and Events before it returns, and its registrar is live only
// while it runs. An async `register` is a problem `freeze` reports, and a
// call it makes after an `await`, or through a registrar kept for later,
// throws: it never changes a tree that may be frozen and in use.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  child,
  component,
  field,
  message,
  type Registrar,
  Registry,
  rootPath,
} from "../src/index.ts";

const actions = message<{ readonly kind: "inc" }>("counter.action");
const kid = component<number>()({
  name: "kid",
  actions,
  reduce(ctx) {
    ctx.update((n) => n + 1);
  },
});

interface State {
  readonly kid: number;
}
const slot = child<State>()("kid", kid);

// The unhandled rejections while `f` runs and its promises settle.
async function unhandledAfter(f: () => void): Promise<unknown[]> {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", listener);
  try {
    f();
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", listener);
  }
  return seen;
}

test("an async register is a problem, and what it registers late changes nothing", async () => {
  let late: unknown;
  const root = component<State>()({
    name: "root",
    actions,
    reduce() {},
    async register(r) {
      await null;
      try {
        r.child(slot, { lens: field("kid") });
      } catch (e) {
        late = e;
        throw e;
      }
    },
  });
  const registry = new Registry<State, undefined>();
  const unhandled = await unhandledAfter(() => registry.root(root));
  assert.deepEqual(unhandled, []);
  assert.match(String(late), /registrar used after its register returned/);
  const r = registry.freeze();
  assert.ok(!r.ok);
  assert.deepEqual(r.problems, [{ kind: "asyncRegister", path: "/" }]);
});

test("a child's async register is a problem at its path", () => {
  const lazyKid = component<number>()({
    name: "lazy",
    actions,
    reduce() {},
    async register() {},
  });
  const lazySlot = child<State>()("kid", lazyKid);
  const root = component<State>()({
    name: "root",
    actions,
    reduce() {},
    register(r) {
      r.child(lazySlot, { lens: field("kid") });
    },
  });
  const registry = new Registry<State, undefined>();
  registry.root(root);
  const r = registry.freeze();
  assert.ok(!r.ok);
  assert.deepEqual(r.problems, [{ kind: "asyncRegister", path: "/kid" }]);
});

test("a registrar kept past its register throws and leaves the frozen tree as it was", () => {
  let kept: Registrar<State, undefined, { readonly kind: "inc" }, never, never> | undefined;
  const root = component<State>()({
    name: "root",
    actions,
    reduce() {},
    register(r) {
      kept = r;
    },
  });
  const registry = new Registry<State, undefined>();
  registry.root(root);
  const protocol = registry.freezeOrThrow();
  assert.throws(
    () => kept?.child(slot, { lens: field("kid") }),
    /\/'s registrar used after its register returned/,
  );
  assert.throws(() => kept?.event(actions, () => {}), /registrar used after/);
  assert.equal(protocol.resolve(rootPath(root).child(slot)).ok, false);
});
