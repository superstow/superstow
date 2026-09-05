/**
 * @deprecated The in-memory realtime bus moved to `lib/realtime/bus`.
 * This re-export keeps the outgoing mock server's handlers and their
 * tests working until the whole subtree is deleted (spec: the frontend
 * suite runs through the IPC transport).
 */

export type { WsEventHandler } from "@/lib/realtime/bus";
export { _resetMockBusForTests, publish, subscribe } from "@/lib/realtime/bus";
