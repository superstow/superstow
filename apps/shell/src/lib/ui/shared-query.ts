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

/** Where the read a reader asked for on mount stands. */
export type MountRead = "reading" | "landed" | "failed";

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
   *  pending Suspense comes later, and would read twice). Says how that read
   *  went: a reader that acts on what it shows must not take a value an older
   *  read left for its own. `none` counts as landed. */
  use(opts?: { readonly read?: "shared" | "fresh" | "none" }): Accessor<MountRead>;
  /** Read, sharing a read already out: for a reader that wants what is there,
   *  not news of a change. True if the read landed, false if it failed. */
  load(): Promise<boolean>;
  /** Read again, and resolve once a read sent after this call has landed
   *  (true) or failed (false). */
  refresh(): Promise<boolean>;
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
  let inFlight: Promise<boolean> | null = null;

  const runFor = (at: number) => (): Promise<boolean> => {
    if (at !== epoch) return Promise.resolve(false);
    const run = (async () => {
      try {
        const next = await read();
        if (at !== epoch) return false;
        batch(() => {
          setValue(() => next);
          setError(undefined);
        });
        return true;
      } catch (err) {
        if (at === epoch) setError(() => err);
        return false;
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
      const [mountRead, setMountRead] = createSignal<MountRead>(
        mode === "none" ? "landed" : "reading",
      );
      if (mode !== "none") {
        onMount(() => {
          const read = mode === "fresh" ? query.refresh() : query.load();
          void read.then((landed) => setMountRead(landed ? "landed" : "failed"));
        });
      }
      return mountRead;
    },
    load: () => (held ? (inFlight ?? fresh()) : Promise.resolve(false)),
    refresh: () => (held ? fresh() : Promise.resolve(false)),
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
