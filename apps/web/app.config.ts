import { defineConfig } from "@solidjs/start/config";
import unocss from "unocss/vite";
import topLevelAwait from "vite-plugin-top-level-await";
import wasm from "vite-plugin-wasm";

const includeDesignRoute = process.env.VITE_INCLUDE_DESIGN_ROUTE !== "false";

// In dev mode the Rust API server runs separately on port 3000.
// The Vite dev server runs on 3001 and proxies /api + /mcp there,
// including WebSocket upgrades for /api/v1/ws.
const API_ORIGIN = process.env.MONDVIEW_API_ORIGIN ?? "http://127.0.0.1:3000";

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
    server: {
      port: 3001,
      proxy: {
        "/api": { target: API_ORIGIN, ws: true },
        "/mcp": { target: API_ORIGIN },
      },
    },
  },
});
