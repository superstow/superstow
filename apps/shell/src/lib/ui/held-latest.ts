import { type Accessor, createMemo, type Resource } from "solid-js";

/**
 * A resource's latest value, kept when a refetch fails.
 *
 * Read `.latest`, not `resource()`, so a refetch never suspends the root
 * `<Suspense>`. But `.latest` throws once the resource has errored, and a
 * memo that throws stops updating and raises an uncaught error. This memo
 * keeps what it held instead, until a refetch lands. `initial` stands in
 * before the first value arrives, and after a first load that failed.
 */
export function heldLatest<T>(resource: Resource<T>, initial: T): Accessor<T> {
  return createMemo<T>((held) => (resource.error ? held : (resource.latest ?? initial)), initial);
}

/**
 * `heldLatest` with null standing in until a first value lands, so a caller
 * can tell "not known yet" from a real value. Kept the same way when a
 * refetch fails; still null after a first load that failed.
 */
export function loadedLatest<T>(resource: Resource<T>): Accessor<T | null> {
  return createMemo<T | null>((held) => (resource.error ? held : (resource.latest ?? held)), null);
}
