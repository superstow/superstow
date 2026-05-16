/**
 * Dev-only mock installer. Wraps globalThis.fetch and routes /api/v1/*
 * requests to the in-memory handlers. Non-matching paths pass through
 * unchanged (so static assets, vinxi HMR, etc. keep working).
 *
 * Production builds must not call install() — entry-client gates the
 * import behind `import.meta.env.DEV`. The Vite tree-shaker drops the
 * whole `mock/` subtree from the production bundle once the import is
 * out of the dependency graph.
 */

import { routeRequest } from "./handlers";
import { consumeFailureInjection, simulateLatency } from "./latency";
import { seed } from "./seed";

const MARKER = Symbol.for("mondview.mock.fetch");

export async function install(): Promise<void> {
  // Idempotent: if globalThis.fetch is already a mondview-mock fetch,
  // re-seeding the store is the only thing needed. If it's not (e.g. tests
  // restored the original between cases), wrap the current fetch.
  await seed();
  if ((globalThis.fetch as { [MARKER]?: true })[MARKER]) return;

  const original = globalThis.fetch.bind(globalThis);

  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url, "http://localhost");
    if (!url.pathname.startsWith("/api/v1/")) {
      return original(input, init);
    }

    await simulateLatency();

    const forcedCode = consumeFailureInjection();
    if (forcedCode) {
      return new Response(JSON.stringify({ code: forcedCode, message: `forced: ${forcedCode}` }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }

    const response = await routeRequest(req);
    if (response) return response;

    return new Response(
      JSON.stringify({
        code: "not_found",
        message: `no mock handler for ${req.method} ${url.pathname}`,
      }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch & { [MARKER]: true };

  (wrapped as { [MARKER]: true })[MARKER] = true;
  globalThis.fetch = wrapped;

  if (typeof console !== "undefined") {
    console.info("[mondview] mock API installed — see src/lib/api/mock/seed.ts for fixtures");
  }
}
