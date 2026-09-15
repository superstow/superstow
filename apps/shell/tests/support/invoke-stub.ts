/**
 * Wrap the installed fake engine's invoke so one command rejects in the
 * command layer's shape — the way a Rust command failure crosses the wire.
 * Everything else still reaches the fake engine.
 */
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export function failCommand(command: string, message: string): void {
  const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } })
    .__TAURI_INTERNALS__;
  const inner = internals.invoke;
  internals.invoke = (cmd, args) =>
    cmd === command ? Promise.reject({ code: "internal", message }) : inner(cmd, args);
}
