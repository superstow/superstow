import { defineConfig } from "@solidjs/start/config";
import unocss from "unocss/vite";
import topLevelAwait from "vite-plugin-top-level-await";
import wasm from "vite-plugin-wasm";

const includeDesignRoute = process.env.VITE_INCLUDE_DESIGN_ROUTE !== "false";

// The web app talks to the Rust API server, which runs separately in dev
// (`just dev-web`). The dev server proxies /api to it, so the browser sees one
// origin and the session cookie just works. The WebSocket upgrade is NOT
// proxied (vinxi runs Vite in middleware mode, where the proxy cannot hook an
// upgrade), so `VITE_REMSTOW_WS_ORIGIN` points realtime at the API port. The desktop build reaches its engine over Tauri IPC and needs no
// proxy, so it gets none.
const IS_DESKTOP = process.env.VITE_DESKTOP === "true";
const API_ORIGIN = process.env.REMSTOW_API_ORIGIN ?? "http://127.0.0.1:3011";

export default defineConfig({
  ssr: false,
  vite: {
    plugins: [wasm(), topLevelAwait(), unocss()],
    resolve: {
      alias: {
        "@": "/src",
        // One transport per build, resolved here so the other is never even
        // imported (see lib/transport/index.ts).
        "@transport-impl": IS_DESKTOP
          ? "/src/lib/transport/impl/desktop.ts"
          : "/src/lib/transport/impl/web.ts",
      },
    },
    define: {
      "import.meta.env.VITE_INCLUDE_DESIGN_ROUTE": JSON.stringify(includeDesignRoute),
    },
    // `just dev-desktop` and `just dev-web` each set PORT.
    server: {
      port: 3006,
      proxy: IS_DESKTOP ? undefined : { "/api": { target: API_ORIGIN } },
    },
  },
});
