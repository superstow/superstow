/**
 * A string key/value store, kept in IndexedDB or in memory. What goes in is
 * opaque: the drafts and the device record are sealed before they get here.
 */

export interface Kv {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** A store that can also list the keys starting with `prefix`. */
export interface ScannableKv extends Kv {
  keys(prefix: string): Promise<ReadonlyArray<string>>;
}

/**
 * One object store in an IndexedDB database of its own. Each call opens the
 * database, runs one request in its own transaction and closes it again, and
 * resolves only once the transaction commits (`oncomplete`), not when the
 * request succeeds: a `readwrite` request's success fires before the commit,
 * so resolving there could report a write as kept that a later abort (quota at
 * commit time) dropped. `blocked`: the error an open that another connection
 * blocks rejects with; without it the open waits.
 */
export function createIdbKv(dbName: string, storeName: string, blocked?: () => Error): ScannableKv {
  function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      if (blocked) req.onblocked = () => reject(blocked());
    });
  }
  async function tx<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const db = await openDb();
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeName, mode);
        const req = run(transaction.objectStore(storeName));
        // The request's own error first: the transaction's is still null when the
        // request's error event fires, and is set only once the abort follows.
        req.onerror = () => reject(req.error);
        transaction.oncomplete = () => resolve(req.result);
        transaction.onabort = () => reject(transaction.error);
        transaction.onerror = () => reject(transaction.error);
      });
    } finally {
      db.close();
    }
  }
  return {
    get: (key) => tx("readonly", (s) => s.get(key) as IDBRequest<string | undefined>),
    set: async (key, value) => {
      await tx("readwrite", (s) => s.put(value, key));
    },
    delete: async (key) => {
      await tx("readwrite", (s) => s.delete(key));
    },
    keys: (prefix) =>
      tx(
        "readonly",
        (s) => s.getAllKeys(IDBKeyRange.bound(prefix, `${prefix}\uffff`)) as IDBRequest<string[]>,
      ),
  };
}

/** A store kept in `data`, for where there is no IndexedDB. A test that hands
 *  two stores one map makes them two tabs of one browser. */
export function createMemoryKv(data = new Map<string, string>()): ScannableKv {
  return {
    get: (key) => Promise.resolve(data.get(key)),
    set: (key, value) => {
      data.set(key, value);
      return Promise.resolve();
    },
    delete: (key) => {
      data.delete(key);
      return Promise.resolve();
    },
    keys: (prefix) => Promise.resolve([...data.keys()].filter((key) => key.startsWith(prefix))),
  };
}
