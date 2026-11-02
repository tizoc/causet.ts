// A host-owned Node event loop for tests. Promise completion belongs to the
// test runner; all Store calls and readiness notifications are synchronous.
import type { ReadinessSubscription } from "../../src/hosting/index.ts";
import { dispatchErrorMessage, type Store } from "../../src/index.ts";

export function driveUntil<S, Svc>(
  store: Store<S, Svc>,
  done: (state: S) => boolean,
  options: { readonly batch?: number; readonly timeout?: number } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const ready = store.readiness();
    let subscription: ReadinessSubscription | undefined;
    let queued: ReturnType<typeof setImmediate> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    function finish(error?: unknown): void {
      if (stopped) return;
      stopped = true;
      subscription?.cancel();
      if (queued !== undefined) clearImmediate(queued);
      if (timeout !== undefined) clearTimeout(timeout);
      if (error === undefined) resolve();
      else reject(error);
    }
    function schedule(): void {
      if (!stopped && queued === undefined) queued = setImmediate(turn);
    }
    function turn(): void {
      queued = undefined;
      if (stopped) return;
      try {
        if (done(store.state)) {
          finish();
          return;
        }
        const result = store.drainEvents(options.batch ?? 64);
        if (!result.ok) {
          finish(new Error(dispatchErrorMessage(result.error)));
          return;
        }
        if (done(store.state)) {
          finish();
          return;
        }
        if (ready.current() === "closed") {
          finish(new Error("Event bus closed before completion"));
          return;
        }
        if (ready.current() === "events") schedule();
      } catch (error) {
        finish(error);
      }
    }
    const registered = ready.subscribe(schedule);
    if (!registered.ok) {
      finish(new Error(registered.error));
      return;
    }
    subscription = registered.subscription;
    timeout = setTimeout(
      () => finish(new Error("Timed out waiting for Events")),
      options.timeout ?? 5_000,
    );
    schedule();
  });
}
