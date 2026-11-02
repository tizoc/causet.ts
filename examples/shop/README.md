# Shop

The first runnable example: a cart lowers its Output into a payment, whose
Service answers through the Event bus. A second run puts the same Payments
component in simulation and delivers two answers in reverse order.

From the repository root:

```sh
pnpm --filter shop start
```

Read [`src/main.ts`](src/main.ts), then the
[guide shop component](../../packages/causet/src/guide/shop.ts).
The expected output is in the [examples index](../README.md). The gateway
is an in-memory stand-in; no payment provider or network is needed.
The workflow assertions run in the normal test suite.
