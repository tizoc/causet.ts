# Changelog

Notable changes to this project are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

No packages have been released. Both packages use `0.0.0` as a development
placeholder; install tarballs from a pinned source checkout until the first release.

## [Unreleased]

### Added

- Typed component trees with distinct Actions, Effects, Events and Outputs,
  admission guards and synchronous deterministic scheduling.
- Routed service replies, request identities, timers and event readiness for
  application-owned driver loops.
- Automatic bug discovery through generated simulations, invariant checks,
  failure shrinking and exact reproduction, with transition harnesses,
  virtual time and simulation across multiple nodes.
- Structured observers, execution statistics, reporting pipelines and projections
  of ordered logs.
- Facts: a component that sets `readsFacts` is told, for each Action, what its
  parent's slot computes from the parent's State (`ChildBinding.facts`), and
  reads it as `ctx.facts`. Observers are told too (`Observer.facts`).
- `Port.toChild`: a lowerer or an Event adapter sends an Action straight to a
  child. `Port` now names its component's State as well as its Actions.
- Log fields worked out from the message (`{ as, get }`), and `sharedFields`, for
  every kind that has them.
- JavaScript packages with type declarations, runnable shop, wallet, P2P and
  projection examples, and tested guide snippets and traces shared across the
  three ports.

[Unreleased]: https://github.com/tizoc/causet.ts/commits/main/
