/**
 * The app's transport instance. Its own module so the test runner can swap in
 * the in-memory fake by aliasing this one specifier (see vitest.config.ts).
 */
import { api } from "@/lib/api/client";
import { createHttpTransport } from "./http";
import { mirrorOpenState } from "./open-flag";
import type { Transport } from "./types";

export const transport: Transport = createHttpTransport({ api });

// The public pages read the lock state from this flag, not the transport.
mirrorOpenState(transport);
