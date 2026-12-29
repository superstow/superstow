import { onTestFinished } from "vitest";

/**
 * Whether `element` has stayed on the page since this was called. A view that
 * reads something still loading takes all of its nearest `<Suspense>` off the
 * page until it lands, and with it the scroll position and the focus, though
 * the same elements come back after.
 */
export function staysOnPage(element: Element): () => boolean {
  let left = false;
  const see = (records: MutationRecord[]) => {
    left ||= records.some((r) => [...r.removedNodes].some((node) => node.contains(element)));
  };
  const observer = new MutationObserver(see);
  observer.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  return () => {
    see(observer.takeRecords());
    return !left;
  };
}
