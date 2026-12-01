import { type Accessor, batch, createSignal, onCleanup, onMount } from "solid-js";
import { coalesce } from "@/lib/transport/coalesce";

/**
 * Something several components hold together for as long as any of them is
 * mounted. `use` holds it from the calling component's creation to its
 * disposal: the first holder starts it, the last stops it.
 */
export function createHold(start: () => () => void): () => void {
  let holders = 0;
  let stop: (() => void) | null = null;
  return () => {
    holders += 1;
    if (holders === 1) stop = start();
    onCleanup(() => {
      holders -= 1;
      if (holders === 0) {
        const stopping = stop;
        stop = null;
        stopping?.();
      }
    });
  };
}

/** One read of the server, shared by every component that shows it. */
export interface SharedQuery<T> {
  /** The last value read; undefined until one lands, and after a reset. */
  readonly value: Accessor<T | undefined>;
  /** Why the last read failed; undefined once one lands. A failure keeps the
   *  value it had. */
  readonly error: Accessor<unknown>;
  /** Hold the query for the calling component's lifetime, and read it on
   *  mount: by default sharing a read already out; `fresh`, a read sent after
   *  the mount (for a surface that acts on what it shows); `none`, no read,
   *  for a caller that reads for itself as it is created (a mount under a
   *  pending Suspense comes later, and would read twice). True once the mount
   *  read has landed or failed, and at once for `none`. */
  use(opts?: { readonly read?: "shared" | "fresh" | "none" }): Accessor<boolean>;
  /** Read, sharing a read already out: for a reader that wants what is there,
   *  not news of a change. */
  load(): Promise<void>;
  /** Read again, and resolve once a read sent after this call has landed. */
  refresh(): Promise<void>;
  /** The server has news: read again. Never shares a read already sent, even
   *  one sent in this same tick, since that one may predate the news. */
  invalidate(): void;
  /** Drop the value and any read in flight: the next account must not see
   *  this one's. */
  reset(): void;
}

/**
 * A shared read: one request serves every mounted reader, news while one is
 * out gets one more after it (see `coalesce`), and the value goes when the
 * last reader does, so nothing of one session outlives it. Nothing is read
 * while nobody holds it.
 *
 * `watch` runs while the query is held, to say when there is news (a realtime
 * subscription, a visibility listener); it returns its own stop.
 */
export function createSharedQuery<T>(
  read: () => Promise<T>,
  opts: {
    readonly watch?: (query: SharedQuery<T>) => () => void;
    /** Two reads that say the same: readers are not told of the second. */
    readonly equals?: (a: T, b: T) => boolean;
  } = {},
): SharedQuery<T> {
  const same = opts.equals;
  const [value, setValue] = createSignal<T | undefined>(
    undefined,
    same ? { equals: (a, b) => a === b || (a !== undefined && b !== undefined && same(a, b)) } : {},
  );
  const [error, setError] = createSignal<unknown>(undefined);
  let held = false;
  // Bumped by a reset: a read sent before it lands nowhere.
  let epoch = 0;
  let inFlight: Promise<void> | null = null;

  const runFor = (at: number) => (): Promise<void> => {
    if (at !== epoch) return Promise.resolve();
    const run = (async () => {
      try {
        const next = await read();
        if (at !== epoch) return;
        batch(() => {
          setValue(() => next);
          setError(undefined);
        });
      } catch (err) {
        if (at === epoch) setError(() => err);
      }
    })().finally(() => {
      if (inFlight === run) inFlight = null;
    });
    inFlight = run;
    return run;
  };
  let fresh = coalesce(runFor(epoch));

  const query: SharedQuery<T> = {
    value,
    error,
    use: (useOpts) => {
      hold();
      const mode = useOpts?.read ?? "shared";
      const [settled, setSettled] = createSignal(mode === "none");
      if (mode !== "none") {
        onMount(() => {
          const read = mode === "fresh" ? query.refresh() : query.load();
          void read.then(() => setSettled(true));
        });
      }
      return settled;
    },
    load: () => (held ? (inFlight ?? fresh()) : Promise.resolve()),
    refresh: () => (held ? fresh() : Promise.resolve()),
    invalidate: () => {
      // After the microtask that closes this tick's read to joiners.
      queueMicrotask(() => void query.refresh());
    },
    reset: () => {
      epoch += 1;
      inFlight = null;
      fresh = coalesce(runFor(epoch));
      batch(() => {
        setValue(undefined);
        setError(undefined);
      });
    },
  };

  const hold = createHold(() => {
    held = true;
    const stopWatching = opts.watch?.(query);
    return () => {
      held = false;
      stopWatching?.();
      query.reset();
    };
  });

  return query;
}
