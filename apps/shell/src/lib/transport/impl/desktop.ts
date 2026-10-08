/**
 * The desktop build's transport, and the test runner's: the component suite
 * drives the IPC transport over the fake engine. Selected by the
 * `@transport-impl` alias (see app.config.ts and vitest.config.ts), so the web
 * build never imports this module.
 */
import { createIpcTransport } from "../ipc";
import type { Transport } from "../types";

export const transport: Transport = createIpcTransport();
