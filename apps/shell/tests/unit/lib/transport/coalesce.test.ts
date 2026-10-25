import { describe, expect, it, vi } from "vitest";
import { coalesce } from "@/lib/transport/coalesce";

/** A run the test resolves by hand, recording how many times it started. */
function controlledRun() {
  const releases: Array<() => void> = [];
  const run = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        releases.push(resolve);
      }),
  );
  return { run, release: (i: number) => releases[i]?.() };
}

describe("coalesce", () => {
  it("shares one run among callers in the same tick", async () => {
    const { run, release } = controlledRun();
    const read = coalesce(run);
    const calls = [read(), read(), read(), read(), read(), read()];
    expect(run).toHaveBeenCalledTimes(1);
    release(0);
    await Promise.all(calls);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("gives a caller arriving mid-run a fresh run, shared with the others", async () => {
    const { run, release } = controlledRun();
    const read = coalesce(run);
    const first = read();
    await Promise.resolve(); // the first run's tick has passed
    const late = [read(), read(), read()];
    expect(run).toHaveBeenCalledTimes(1); // the follow-up waits for the first
    release(0);
    await first;
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    release(1);
    await Promise.all(late);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("still runs the follow-up when the first run fails", async () => {
    let n = 0;
    const read = coalesce(() =>
      n++ === 0 ? Promise.reject(new Error("down")) : Promise.resolve(),
    );
    const first = read();
    await Promise.resolve();
    const late = read();
    await expect(first).rejects.toThrow("down");
    await expect(late).resolves.toBeUndefined();
    expect(n).toBe(2);
  });

  it("starts afresh once idle", async () => {
    const run = vi.fn(() => Promise.resolve());
    const read = coalesce(run);
    await read();
    await read();
    expect(run).toHaveBeenCalledTimes(2);
  });
});
