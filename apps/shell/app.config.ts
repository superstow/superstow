import { defineConfig } from "@solidjs/start/config";
import unocss from "unocss/vite";
import topLevelAwait from "vite-plugin-top-level-await";
import wasm from "vite-plugin-wasm";

const includeDesignRoute = process.env.VITE_INCLUDE_DESIGN_ROUTE !== "false";

export default defineConfig({
  ssr: false,
  vite: {
    plugins: [wasm(), topLevelAwait(), unocss()],
    resolve: {
      alias: {
        "@": "/src",
      },
    },
    define: {
      "import.meta.env.VITE_INCLUDE_DESIGN_ROUTE": JSON.stringify(includeDesignRoute),
    },
    // No proxy: the shell reaches its engine over Tauri IPC, not over HTTP.
    // This used to forward /api and /mcp to a Rust server on :3000 for the
    // browser client, which no longer exists. `just dev-desktop` sets PORT.
    server: {
      port: 3006,
    },
  },
});
