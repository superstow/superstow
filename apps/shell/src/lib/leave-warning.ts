/** Have the browser ask before this page is left, until the returned function is
 *  called. The words of the question are the browser's own. */
export function holdLeaveWarning(): () => void {
  const onLeave = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    // Older browsers ask only when this is set.
    e.returnValue = true;
  };
  globalThis.addEventListener?.("beforeunload", onLeave);
  return () => globalThis.removeEventListener?.("beforeunload", onLeave);
}
