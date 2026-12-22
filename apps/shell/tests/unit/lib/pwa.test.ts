/**
 * The "new version" notice is for a page running older code than the newest
 * worker. Pages are fetched network first, so a page that loads online already
 * runs the version its load found: that one takes over quietly when no other
 * window is open, and only a version that turns up later, one found offline,
 * or one other windows still run older code beside, is offered.
 */

import { describe, expect, it, vi } from "vitest";
import { offerUpdates, type WorkerContainer } from "@/lib/pwa";

/** Windows of the app open, this one included, as the worker counts them. */
let openWindows = 1;

class FakeWorker extends EventTarget {
  readonly messages: unknown[] = [];
  tookOver = false;
  constructor(public state: ServiceWorkerState) {
    super();
  }
  /** As `sw.js` answers: it takes over only for the one window open. */
  postMessage(message: unknown, ports: MessagePort[] = []) {
    this.messages.push(message);
    if (message !== "take-over-if-alone") return;
    this.tookOver = openWindows === 1;
    ports[0]?.postMessage(this.tookOver);
  }
  become(state: ServiceWorkerState) {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}

class FakeRegistration extends EventTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  /** What a check for a newer worker does; by default, finds nothing. */
  check: () => Promise<void> = async () => {};
  update() {
    return this.check();
  }
  /** A newer worker found and installed behind the page. */
  install(): FakeWorker {
    const worker = new FakeWorker("installing");
    this.installing = worker;
    this.dispatchEvent(new Event("updatefound"));
    queueMicrotask(() => {
      this.installing = null;
      this.waiting = worker;
      worker.become("installed");
    });
    return worker;
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

async function load(opts: {
  controlled: boolean;
  setUp: (registration: FakeRegistration) => void;
  windows?: number;
}) {
  openWindows = opts.windows ?? 1;
  const registration = new FakeRegistration();
  opts.setUp(registration);
  const events = new EventTarget();
  const container: WorkerContainer = {
    controller: opts.controlled ? (new FakeWorker("activated") as unknown as ServiceWorker) : null,
    register: async () => registration as unknown as ServiceWorkerRegistration,
    addEventListener: (type, listener) => events.addEventListener(type, listener, { once: true }),
  };
  const offers: Array<() => void> = [];
  const reload = vi.fn();
  await offerUpdates(container, (apply) => offers.push(apply), reload);
  await settle();
  return { registration, offers, reload, events };
}

describe("the new version notice", () => {
  it.each([
    {
      name: "a first visit",
      controlled: false,
      setUp: (r: FakeRegistration) => {
        r.check = async () => void r.install();
      },
      offered: false,
    },
    {
      name: "the version this page loaded, found as it loads",
      controlled: true,
      setUp: (r: FakeRegistration) => {
        r.check = async () => void r.install();
      },
      offered: false,
    },
    {
      name: "the version this page loaded, already waiting",
      controlled: true,
      setUp: (r: FakeRegistration) => {
        r.waiting = new FakeWorker("installed");
      },
      offered: false,
    },
    {
      name: "a waiting version, while offline",
      controlled: true,
      setUp: (r: FakeRegistration) => {
        r.waiting = new FakeWorker("installed");
        r.check = () => Promise.reject(new TypeError("offline"));
      },
      offered: true,
    },
    {
      // Taking over would clear the cache the other window's code loads from.
      name: "the version this page loaded, with another window open",
      controlled: true,
      setUp: (r: FakeRegistration) => {
        r.waiting = new FakeWorker("installed");
      },
      windows: 2,
      offered: true,
    },
  ])("is offered for $name: $offered", async ({ controlled, setUp, windows, offered }) => {
    const { offers, registration } = await load({ controlled, setUp, windows });
    expect(offers.length > 0).toBe(offered);
    // One loaded already takes over without a reload when it is alone; none
    // takes over behind another window's back.
    expect(registration.waiting?.tookOver ?? false).toBe(controlled && !offered);
    expect(registration.waiting?.messages ?? []).not.toContain("skip-waiting");
  });

  it("is offered for a version deployed while the page is open, and reloads into it", async () => {
    const { registration, offers, reload, events } = await load({
      controlled: true,
      setUp: () => {},
    });
    expect(offers).toHaveLength(0);

    const later = registration.install();
    await settle();
    expect(offers).toHaveLength(1);
    offers[0]?.();
    expect(later.messages).toEqual(["skip-waiting"]);
    events.dispatchEvent(new Event("controllerchange"));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads at once when another tab already switched to the new version", async () => {
    const { registration, offers, reload } = await load({
      controlled: true,
      setUp: () => {},
    });
    const later = registration.install();
    await settle();
    later.become("activated");
    offers[0]?.();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
