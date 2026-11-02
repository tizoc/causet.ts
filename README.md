<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tizoc/causet.ts/main/assets/logo-dark.svg">
  <img src="https://raw.githubusercontent.com/tizoc/causet.ts/main/assets/logo.svg" alt="" width="120" height="36">
</picture>

# causet

The TypeScript implementation of Causet: event-driven systems as explicit,
composable state machines, with automatic bug finding through deterministic
simulation.

You define the operations your system can perform and the rules it must
obey. Causet generates simulated test runs that vary inputs, event delivery,
time and modeled failures. It checks your invariants after every input,
shrinks failing runs and gives you the choices needed to reproduce them.

> **Unreleased.** Neither package is published on npm yet. Use a
> commit-pinned checkout and install the tarballs built from it, as below.

The [changelog](https://github.com/tizoc/causet.ts/blob/main/CHANGELOG.md) tracks notable changes.

Each component owns a piece of State and changes it only in its reducer, in
answer to an Action. It never touches the world directly: it asks for work
with Effects, which Services carry out, and hears back through Events. A
Store runs the components one input at a time, in a fixed order, with time
from its own clock. So the same components run against the real world or a
simulated one, and a test can deliver answers in any order it likes,
generate thousands of runs, and repeat a failing one exactly.

**[Read the guide](https://tizoc.github.io/causet/)**, shared with the Rust
and OCaml ports: the model and the rules, every example in all three
languages. This port behaves as they do: the same scheduling, the same
instance IDs and traces, the same generated runs from the same seed.

## Find bugs automatically

A simulated payment gateway has a total budget of 100. Its bug is forgetting
to deduct earlier approvals. This test generates charges and decides when
to deliver replies, checking that total payments stay within the budget.
It checks the fixed gateway, then finds and shrinks a failure in the faulty
one and verifies that replay fails the same way.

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

```text
seed 1: node shop: invariant "paid within budget"
shrunk 13 choices to 7
choices [1, 1, 51, 1, 1, 48, 0]
```

The shrunk run charges 52 and 49, then delivers both replies: 101 paid from
a budget of 100. `search` lets this example assert that a known bug is found;
use `check` in ordinary tests to fail on a discovered violation. Keeping the
shrunk choices gives you a reproducible regression test.

## Packages

| Import              | Contents                                                                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `causet`            | Messages, components, the Registry and Protocol, the Store (`Store.start`, `store.mount`), timers, `Pending`, `SortedMap` and `SortedSet`, bug reports, the `Harness`. |
| `causet/observers`  | What an observer is told, `TraceLog` and `BugLog`; a logger over a small `LogSink` interface, `logAt`, and `Stats`.                                                    |
| `causet/hosting`    | Driving a Store from a host and building its Event bus by hand: `eventBus`, `heldBus`, readiness, held Events, a driven timer's control.                               |
| `causet/invariants` | What a Store's invariants are told, and taking them to the Store that replaces it after a restart.                                                                     |
| `causet/test`       | Generated runs (`check`, `search`, `replay`, shrinking, the determinism double run), `Node`, `Scenario`, `Group`, `InFlight`, `Swarm`.                                 |
| `causet/projection` | Projections of an ordered log, the `Projector` with warm-up, `checkRestarts` and `checkIncremental`.                                                                   |
| `causet/guide`      | The guide's example shop: an example application, not a stable API.                                                                                                    |
| `causet-reporting`  | The reporting pipeline: dedupe, rate limits, sampling, metric aggregation, JSON-lines records; `causet-reporting/node` adds a file dump.                               |

Start with the runnable shop (`pnpm --filter shop start`). The
[examples index](examples/README.md) gives a reading order and commands for
the larger examples, each with its tests and generated runs:
`p2p` and `p2p-node` (a reusable P2P component and a node on a simulated
network), `wallet-send`, and `chain-placement`.

## Installation from a pinned checkout

Use Node 24 and the pnpm version named in `package.json`. Replace
`COMMIT_SHA` with a full commit of this repository:

```sh
git clone https://github.com/tizoc/causet.ts.git
cd causet.ts
git checkout --detach COMMIT_SHA
pnpm install --frozen-lockfile
pnpm --dir packages/causet-reporting pack --pack-destination ../../artifacts
pnpm --dir packages/causet pack --pack-destination ../../artifacts
```

Packing builds JavaScript and declarations; type-checking against the
declarations needs TypeScript 5.4 or newer, since they use `NoInfer`. From
your application, install the tarball you need (or both). For example, keep
a copy in your application's `vendor/` directory so its dependency paths
stay relative:

```sh
mkdir -p vendor
cp /absolute/path/to/causet.ts/artifacts/*.tgz vendor/
npm install ./vendor/causet-0.0.0.tgz
npm install ./vendor/causet-reporting-0.0.0.tgz
```

Keep the chosen source revision and tarballs with your project's dependency
setup, and commit its lockfile. The repository root is a private workspace;
installing its Git URL directly does not install either library package.

## Development

Node 24 and pnpm:

```sh
pnpm install
pnpm --filter shop start         # one checkout, then reordered replies in simulation
pnpm test                       # every package's tests, and the guide's examples
pnpm check                      # type-checks the workspace
pnpm lint                       # format and lint with Biome
pnpm --filter causet doctest    # the guide's examples alone (packages/causet/guide)
pnpm --filter causet bench      # ns and bytes per execution
```

Tests run on the `.ts` sources directly. What is published is JavaScript
and declarations, which `tsc -b` builds when a package is packed: publish
with `pnpm publish`, which also swaps in the `publishConfig` exports (npm
would publish the `.ts` exports, which Node does not load from
`node_modules`). `pnpm test` ends by packing both packages, installing
them with npm outside the workspace, and loading and type-checking them
there.

## License

Apache-2.0.
