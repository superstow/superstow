import { defineConfig } from "@solidjs/start/config";
import unocss from "unocss/vite";

const includeDesignRoute = process.env.VITE_INCLUDE_DESIGN_ROUTE !== "false";

export default defineConfig({
  ssr: false,
  vite: {
    plugins: [unocss()],
    resolve: {
      alias: {
        "@": "/src",
      },
    },
    define: {
      "import.meta.env.VITE_INCLUDE_DESIGN_ROUTE": JSON.stringify(includeDesignRoute),
    },
  },
});
