import { homedir } from "node:os";
import { resolve } from "node:path";
import { defineConfig } from "@solidjs/start/config";
import unocss from "unocss/vite";
import topLevelAwait from "vite-plugin-top-level-await";
import wasm from "vite-plugin-wasm";
import { writePagePolicy } from "./build/csp";
import { refuseLocalPaths, relativeRouteFiles } from "./build/local-paths";
import { stampServiceWorker } from "./build/service-worker";
import { missingSiteSettings, productionEnv } from "./build/site-settings";

const includeDesignRoute = process.env.VITE_INCLUDE_DESIGN_ROUTE !== "false";

// The web app talks to the Rust API server, which runs separately in dev
// (`just dev-web`). The dev server proxies /api to it, so the browser sees one
// origin and the session cookie just works. The WebSocket upgrade is NOT
// proxied (vinxi runs Vite in middleware mode, where the proxy cannot hook an
// upgrade), so `VITE_SUPERSTOW_WS_ORIGIN` points realtime at the API port.
const API_ORIGIN = process.env.SUPERSTOW_API_ORIGIN ?? "http://127.0.0.1:3011";

const app = defineConfig({
  ssr: false,
  vite: {
    plugins: [wasm(), topLevelAwait(), unocss(), relativeRouteFiles()],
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

// The public site must say who runs it and where the data lives; refuse to
// build it without that, rather than ship pages that leave it out.
app.hooks.hook("app:build:start", () => {
  const missing = missingSiteSettings(productionEnv(process.cwd(), process.env));
  if (missing.length > 0) {
    throw new Error(`SUPERSTOW_PUBLIC_SITE build is missing: ${missing.join(", ")}`);
  }
});

// Once the static output is complete, refuse it if it names a folder on the
// build machine (the home folder or the checkout), since it is served to every
// visitor. Then write the page's Content-Security-Policy (it hashes the page's
// inline scripts), then give the service worker this build's id, so a deploy
// reaches browsers that already have the app installed. In that order: the id
// hashes the finished page.
app.hooks.hook(
  "app:build:nitro:prerender:end",
  async ({ nitro }: { nitro: { options: { output: { publicDir: string } } } }) => {
    const publicDir = nitro.options.output.publicDir;
    await refuseLocalPaths(publicDir, [homedir(), resolve(process.cwd(), "../..")]);
    const env = productionEnv(process.cwd(), process.env);
    await writePagePolicy(publicDir, env.VITE_SUPERSTOW_WS_ORIGIN);
    await stampServiceWorker(publicDir);
  },
);

export default app;
