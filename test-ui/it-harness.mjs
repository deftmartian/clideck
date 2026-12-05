// Shared helpers for the fake-DOM suites (test-ui/*-it.mjs).
/** Polls until the condition is truthy and returns its value; throws with the label on timeout (a result is never ignored). */
export async function waitFor(condition, { timeout = 5000, interval = 5, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await condition();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeout} ms waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
