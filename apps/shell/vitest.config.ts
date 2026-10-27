import { resolve } from "node:path";
import solid from "vite-plugin-solid";
import topLevelAwait from "vite-plugin-top-level-await";
import wasm from "vite-plugin-wasm";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [wasm(), topLevelAwait(), solid()],
  // Not this folder: its .env.local holds the hosted site's real details, and
  // the suite must read the same on every machine. Nothing lives here.
  envDir: resolve(__dirname, "tests/env"),
  resolve: {
    alias: [
      // The component suites run on the in-memory fake transport. The web
      // transport has its own suite against a fake server.
      {
        find: /^@\/lib\/transport\/singleton$/,
        replacement: resolve(__dirname, "tests/support/fake-transport/transport.ts"),
      },
      { find: "@", replacement: resolve(__dirname, "src") },
    ],
    conditions: ["development", "browser"],
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./tests/setup.ts"],
    include: ["tests/**/*.{test,spec}.{ts,tsx}"],
    // The default of five seconds is a tripwire for this suite: several tests
    // derive a content key with argon2id, which is deliberately slow, and a
    // component test may do it more than once. On a loaded machine or a
    // smaller CI runner those tests time out while remaining perfectly
    // correct. The timeout is here to catch a hang, not to measure argon2id.
    testTimeout: 20_000,
  },
});
