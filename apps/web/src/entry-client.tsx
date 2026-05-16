// @refresh reload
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
