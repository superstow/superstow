/**
 * The web build's transport. Selected by the `@transport-impl` alias (see
 * app.config.ts), so the desktop build never imports this module, nor the
 * browser crypto and wasm it pulls in.
 */
import { api } from "@/lib/api/client";
import { createHttpTransport } from "../http";
import type { Transport } from "../types";

export const transport: Transport = createHttpTransport({ api });
