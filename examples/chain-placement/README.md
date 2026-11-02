# Chain placement projection

An advanced projection example: derive where produced blocks landed from
reports that arrive late and out of order. This exercises the projection
and reporting model rather than the Action/Effect component lifecycle.

Start with [`src/record.ts`](src/record.ts) for the input records,
[`src/classify.ts`](src/classify.ts) for the pure classifier, then
[`src/projection.ts`](src/projection.ts) for incremental state and
its bounded context. The tests compare against recomputing from scratch,
check restarts and pin the edge cases generation found.

From the repository root:

```sh
pnpm --filter chain-placement test
```

Success is a passing test suite. Reports and chains are generated in
memory; no node or external log service is needed.
