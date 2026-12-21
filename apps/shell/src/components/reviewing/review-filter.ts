import { createSignal } from "solid-js";
import { DEFAULT_FILTER_STATE, type FilterState } from "./FilterBar";

/**
 * The queue's filter and sort, kept for the session rather than by the queue
 * page: an accept from a proposal's own page goes back to the queue, which
 * would otherwise start over unfiltered, and the review editor counts its
 * place and steps to the next one in the same filtered order.
 */
const [filter, setFilter] = createSignal<FilterState>(DEFAULT_FILTER_STATE);
const [barOpen, setBarOpen] = createSignal(false);

export const reviewFilter = filter;
export const setReviewFilter = setFilter;
/** Whether the filter bar shows. */
export const filterBarOpen = barOpen;
export const setFilterBarOpen = setBarOpen;

/** Back to unfiltered: the session ended, or a test starts. */
export function resetReviewFilter(): void {
  setFilter(DEFAULT_FILTER_STATE);
  setBarOpen(false);
}
