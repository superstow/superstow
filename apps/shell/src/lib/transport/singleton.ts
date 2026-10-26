/**
 * The app's transport instance. Its own module so the test runner can swap in
 * the in-memory fake by aliasing this one specifier (see vitest.config.ts).
 */
import { api } from "@/lib/api/client";
import { createHttpTransport } from "./http";
import type { Transport } from "./types";

export const transport: Transport = createHttpTransport({ api });
