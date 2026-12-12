// OM8: a panel that is "working" must stop working when its action throws (network drop, a deploy that changed action ids),
// or the buttons it disabled stay disabled for good.

/** Marks the work busy, runs it, and always marks it idle again. A thrown error goes to `onThrow` instead of escaping. */
export async function whileBusy<T>(setBusy: (busy: boolean) => void, run: () => Promise<T>, onThrow: (e: unknown) => void): Promise<T | undefined> {
  setBusy(true);
  try {
    return await run();
  } catch (e) {
    onThrow(e);
    return undefined;
  } finally {
    setBusy(false);
  }
}

/** The error code shown when an action never answered. */
export const NO_ANSWER = "network_error";
