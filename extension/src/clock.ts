// The clock, injected everywhere rather than reached for.
//
// Every timing rule in this extension is a number the protocol fixes: a 45 s
// dead-stream deadline, a 30 s keepalive, a backoff capped at 30 s. A test
// that has to wait those out in real time is a test nobody runs, so the two
// functions that make time pass are an interface.

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(handle: number): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  // setTimeout in a service worker returns a number, unlike Node's Timeout
  // object, so the cast is the truth about the platform this runs on.
  setTimeout: (fn, ms) => setTimeout(fn, ms) as unknown as number,
  clearTimeout: (handle) => clearTimeout(handle),
};

/** A cancellable sleep built on an injected clock. */
export function sleep(clock: Clock, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const handle = clock.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clock.clearTimeout(handle);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
