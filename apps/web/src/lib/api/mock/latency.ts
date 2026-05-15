/**
 * Latency + failure injection for the mock backend.
 *
 * Latency: each request sleeps for a uniformly random 80-200ms slice
 * before the handler runs, so loading states render the way they will
 * in production. Override via `window.__mvMockLatency = false` (disable)
 * or set a fixed-number override `window.__mvMockLatency = 50`.
 *
 * Failure injection: setting `window.__mvMockFail = "rate_limited"` (or
 * any other ApiErrorCode) forces the next response into that code, then
 * clears itself. Lets surfaces be exercised against the full error
 * surface without writing a real backend.
 */

import type { ApiErrorCode } from "../errors";

type MockWindow = {
  __mvMockLatency?: boolean | number;
  __mvMockFail?: ApiErrorCode;
};

const win = (): MockWindow | undefined =>
  typeof window === "undefined" ? undefined : (window as unknown as MockWindow);

export async function simulateLatency(): Promise<void> {
  const setting = win()?.__mvMockLatency;
  if (setting === false) return;
  const ms = typeof setting === "number" ? setting : 80 + Math.random() * 120;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export function consumeFailureInjection(): ApiErrorCode | null {
  const w = win();
  if (!w?.__mvMockFail) return null;
  const code = w.__mvMockFail;
  delete w.__mvMockFail;
  return code;
}
