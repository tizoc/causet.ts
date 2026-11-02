<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tizoc/causet.ts/main/assets/logo-dark.svg">
  <img src="https://raw.githubusercontent.com/tizoc/causet.ts/main/assets/logo.svg" alt="" width="120" height="36">
</picture>

# causet

Event-driven systems as explicit, composable state machines, with automatic
bug finding through deterministic simulation.

You define the operations your system can perform and the rules it must
obey. Causet generates simulated test runs that vary inputs, event delivery,
time and modeled failures. It checks your invariants after every input,
shrinks failing runs and gives you the choices needed to reproduce them.

See [a generated test find, shrink and reproduce a payment bug](https://tizoc.github.io/causet/#find-bugs-automatically).

**Unreleased:** this package is not published on npm yet. Use a commit-pinned
checkout and build a tarball following the repository's [installation
instructions](https://github.com/tizoc/causet.ts#installation-from-a-pinned-checkout).

Type-checking against it needs TypeScript 5.4 or newer: its declarations use
`NoInfer`. `causet/guide` is the guide's example application, not a stable
API.

[Read the guide](https://tizoc.github.io/causet/).
