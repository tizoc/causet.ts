// The packages as an application gets them: packed as they are published,
// installed with npm into a folder outside the workspace, then imported by
// Node and type-checked by TypeScript there. Inside the workspace a
// package's exports are its `.ts` sources, which Node strips the types
// from; it refuses to under `node_modules`, so what is published is
// JavaScript and declarations (`publishConfig.exports`), and only an
// installed copy shows whether they work.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const workspace = join(import.meta.dirname, "..");

function run(command: string, args: readonly string[], cwd: string): void {
  try {
    execFileSync(command, args, { cwd, encoding: "utf8", stdio: "pipe" });
  } catch (e) {
    const { stdout, stderr } = e as { stdout?: string; stderr?: string };
    assert.fail(`${command} ${args.join(" ")} failed:\n${stdout ?? ""}${stderr ?? ""}`);
  }
}

const subpaths = [
  "causet",
  "causet/test",
  "causet/observers",
  "causet/hosting",
  "causet/invariants",
  "causet/projection",
  "causet/guide",
  "causet-reporting",
  "causet-reporting/node",
];

// Every export loads, and the guide's shop takes an order and is paid.
const program = `
import assert from "node:assert/strict";
import { ManualClock, rootPath, Store, Timer } from "causet";
import { approveUpTo, cartSlot, empty, open, shopRoot } from "causet/guide";
import { DEFAULT_WORKER_CAPACITY, EventReadiness } from "causet/hosting";
import { Invariants } from "causet/invariants";
import { TraceLog } from "causet/observers";

for (const name of ${JSON.stringify(subpaths)}) {
  const m = await import(name);
  assert.ok(Object.keys(m).length > 0, name + " exports nothing");
}
const shop = open({ clock: new ManualClock(1_000) });
const ready = shop.store.readiness();
assert.ok(ready instanceof EventReadiness);
let wakes = 0;
const registered = ready.subscribe(() => { wakes++; });
assert.ok(registered.ok);
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price: 4 });
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
assert.equal(wakes, 1);
assert.equal(ready.current(), "events");
shop.store.drainEvents(16);
assert.deepEqual(shop.store.state.payments.paid, [4]);
registered.subscription.cancel();
shop.store.close();
assert.equal(ready.current(), "closed");
const { timer, control } = Timer.driven(new ManualClock(1_000));
assert.equal(control.fireDue(), 0);
timer.stop();

// A Store started from its root component, and a mount resolved through it.
const services = { gateway: approveUpTo(100) };
const { store, sink } = Store.startOrThrow(shopRoot, { state: empty, services });
assert.equal(sink, store.sink);
const log = new TraceLog();
store.addObserver(log);
const cart = store.mountOrThrow(rootPath(shopRoot).child(cartSlot));
store.dispatchOrThrow(cart, { kind: "cart.add", item: "tea", price: 4 });
assert.equal(store.state.cart.total, 4);
assert.equal(log.entries.length, 1);
assert.ok(store.takeInvariants() instanceof Invariants);
assert.equal(DEFAULT_WORKER_CAPACITY, 1024);
`;

// The declarations resolve and carry real types: were any of them `any`,
// the call the types refuse would type-check, and the expected error would
// be reported as unused.
const typed = `
import { Child, ManualClock, Mount, Path, Protocol, Reply, rootPath, Sink, Store, type Message, type StartResult } from "causet";
import { EventReadiness, Held, Inbox, TimerControl } from "causet/hosting";
import type { Swarm } from "causet/test";
import type { Logger, Observer } from "causet/observers";
import type { Bus, EventAvailability, ReadinessSubscription } from "causet/hosting";
import { type InvariantStep, Invariants } from "causet/invariants";
import type { Projection } from "causet/projection";
import { approveUpTo, cartAction, cartSlot, empty, open, shopRoot, type ShopServices, type ShopState } from "causet/guide";
import type { Pipeline } from "causet-reporting";
import type { nodeFileDump } from "causet-reporting/node";

export type Uses = [
  Swarm<unknown>,
  Logger,
  Observer,
  Bus,
  InvariantStep,
  Invariants<ShopState>,
  Projection<unknown, unknown>,
  Pipeline,
  typeof nodeFileDump,
];
const services = { gateway: approveUpTo(100) };
const started: StartResult<ShopState, ShopServices> = Store.start(shopRoot, { state: empty, services });
const mounted = started.ok ? started.store.mount(rootPath(shopRoot).child(cartSlot)) : undefined;
// @ts-expect-error: the shop's State is not a number
Store.start(shopRoot, { state: 0, services });
const shop = open({ clock: new ManualClock(1_000) });
const paid: readonly number[] = shop.store.state.payments.paid;
const action: Message<unknown> = cartAction;
const availability: EventAvailability | undefined = shop.store.readiness().current();
const result = shop.store.readiness().subscribe(() => {});
if (!result.ok) throw new Error(result.error);
const subscription: ReadinessSubscription = result.subscription;
subscription.cancel();
// @ts-expect-error: a cart has no such Action
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.nothing" });
// The Store makes these; none has a public constructor.
// @ts-expect-error: made by the Store
new EventReadiness();
// @ts-expect-error: made by the Store
new Mount();
// @ts-expect-error: made by rootPath and child
new Path();
// @ts-expect-error: made by child
new Child();
// @ts-expect-error: made by an Effect context
new Reply();
// @ts-expect-error: made with a bus
new Sink();
// @ts-expect-error: made with a bus
new Inbox();
// @ts-expect-error: made with a held bus
new Held();
// @ts-expect-error: made by freeze
new Protocol();
// @ts-expect-error: made with a driven timer
new TimerControl();
// @ts-expect-error: taken from a Store
new Invariants();
// Invariants keep the State type they were registered for.
declare const counted: Invariants<number>;
// @ts-expect-error: invariants of another State
shop.store.restoreInvariants(counted);
shop.store.restoreInvariants(shop.store.takeInvariants());
export { action, availability, subscription, paid, mounted };
`;

test("the packed packages load in Node and type-check when installed", () => {
  const dir = mkdtempSync(join(tmpdir(), "causet-installed-"));
  try {
    for (const name of ["causet", "causet-reporting"]) {
      run("pnpm", ["pack", "--pack-destination", dir], join(workspace, "packages", name));
    }
    const tarballs = readdirSync(dir)
      .filter((f) => f.endsWith(".tgz"))
      .map((f) => join(dir, f));
    assert.equal(tarballs.length, 2);

    const app = join(dir, "app");
    mkdirSync(app);
    writeFileSync(
      join(app, "package.json"),
      '{ "name": "app", "private": true, "type": "module" }',
    );
    run("npm", ["install", "--offline", "--no-audit", "--no-fund", ...tarballs], app);

    for (const name of ["causet", "causet-reporting"]) {
      const installed = join(app, "node_modules", name);
      assert.ok(readFileSync(join(installed, "README.md"), "utf8").includes(name));
      assert.ok(readFileSync(join(installed, "LICENSE"), "utf8").includes("Apache License"));
    }

    writeFileSync(join(app, "main.js"), program);
    run(process.execPath, ["main.js"], app);

    writeFileSync(join(app, "main.ts"), typed);
    writeFileSync(
      join(app, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "es2024",
          lib: ["es2024"],
          module: "nodenext",
          moduleResolution: "nodenext",
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          types: ["node"],
          typeRoots: [join(workspace, "node_modules/@types")],
        },
        files: ["main.ts"],
      }),
    );
    run(join(workspace, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"], app);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
