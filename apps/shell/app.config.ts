import { defineConfig } from "@solidjs/start/config";
import unocss from "unocss/vite";
import topLevelAwait from "vite-plugin-top-level-await";
import wasm from "vite-plugin-wasm";
import { stampServiceWorker } from "./build/service-worker";

const includeDesignRoute = process.env.VITE_INCLUDE_DESIGN_ROUTE !== "false";

// The web app talks to the Rust API server, which runs separately in dev
// (`just dev-web`). The dev server proxies /api to it, so the browser sees one
// origin and the session cookie just works. The WebSocket upgrade is NOT
// proxied (vinxi runs Vite in middleware mode, where the proxy cannot hook an
// upgrade), so `VITE_REMSTOW_WS_ORIGIN` points realtime at the API port.
const API_ORIGIN = process.env.REMSTOW_API_ORIGIN ?? "http://127.0.0.1:3011";

const app = defineConfig({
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
    // `just dev-web` sets PORT.
    server: {
      port: 3006,
      proxy: { "/api": { target: API_ORIGIN } },
    },
  },
});

// Once the static output is complete, give the service worker this build's
// id, so a deploy reaches browsers that already have the app installed.
app.hooks.hook(
  "app:build:nitro:prerender:end",
  async ({ nitro }: { nitro: { options: { output: { publicDir: string } } } }) => {
    await stampServiceWorker(nitro.options.output.publicDir);
  },
);

export default app;
