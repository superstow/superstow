/**
 * Which build this is. The web app and the desktop app share one shell; the
 * desktop build sets `VITE_DESKTOP=true`, which Vite inlines as a literal, so
 * Rollup drops the branch a build does not take.
 *
 * A module rather than an inline check so a component test can mock it per
 * file (`vi.mock("@/lib/platform", ...)`) to exercise a desktop-only action,
 * without flipping the transport and realtime singletons, which read the flag
 * themselves.
 */
export const IS_DESKTOP = import.meta.env.VITE_DESKTOP === "true";
