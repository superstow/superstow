// ponytail: no `@refresh reload` here — it forces a full page reload on every
// HMR update, which wipes the memory-only E2EE content key and re-locks the app
// mid-session during development. Granular HMR preserves module state (the key).
// Dev-only concern; the pragma is stripped from production builds either way.
import { mount, StartClient } from "@solidjs/start/client";

const root = document.getElementById("app");
if (!root) throw new Error("Root element #app not found");

async function start(): Promise<void> {
  if (import.meta.env.DEV) {
    const { install } = await import("./lib/api/mock/install");
    await install();
  }
  mount(() => <StartClient />, root!);
}

void start();
