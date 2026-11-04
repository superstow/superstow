/**
 * A device record kept in the page, for the suites: jsdom has no IndexedDB. The
 * shipped code never falls back to memory: where there is no store it refuses shared
 * writes. The real IndexedDB code runs in `device-record.test.ts`, on fake-indexeddb.
 */

import type { DeviceBackend } from "@/lib/transport/device-record";

export function createMemoryDeviceBackend(): DeviceBackend {
  const data = new Map<string, string>();
  return {
    get: (k) => Promise.resolve(data.get(k)),
    set: (k, v) => {
      data.set(k, v);
      return Promise.resolve();
    },
    delete: (k) => {
      data.delete(k);
      return Promise.resolve();
    },
  };
}
