import { render } from "@solidjs/testing-library";
import { createSignal, Show } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createSharedQuery, type SharedQuery } from "@/lib/ui/shared-query";

/** A read whose answers the test hands out one at a time. */
function heldReads<T>() {
  const answers: Array<{ resolve: (v: T) => void; reject: (e: unknown) => void }> = [];
  const read = vi.fn(
    () =>
      new Promise<T>((resolve, reject) => {
        answers.push({ resolve, reject });
      }),
  );
  return { read, answers };
}

/** Mount `n` readers of the query, each showing its value. */
function mountReaders<T>(query: SharedQuery<T>, n: number) {
  const [shown, setShown] = createSignal(true);
  const view = render(() => (
    <Show when={shown()}>
      {Array.from({ length: n }, () => {
        query.use();
        return <span data-testid="reader">{String(query.value() ?? "none")}</span>;
      })}
    </Show>
  ));
  return { ...view, unmountReaders: () => setShown(false) };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("createSharedQuery", () => {
  it("serves every reader mounted together from one read", async () => {
    const { read, answers } = heldReads<number>();
    const query = createSharedQuery(read);
    const view = mountReaders(query, 3);
    expect(read).toHaveBeenCalledTimes(1);
    answers[0]?.resolve(7);
    await vi.waitFor(() =>
      expect(view.getAllByTestId("reader").map((r) => r.textContent)).toEqual(["7", "7", "7"]),
    );
  });

  it("a reader mounted while a read is out shares it", async () => {
    const { read, answers } = heldReads<number>();
    const query = createSharedQuery(read);
    mountReaders(query, 1);
    await settle();
    mountReaders(query, 1);
    expect(read).toHaveBeenCalledTimes(1);
    answers[0]?.resolve(1);
    await vi.waitFor(() => expect(query.value()).toBe(1));
  });

  it("a fresh reader mounted while a read is out gets one sent after it", async () => {
    const { read, answers } = heldReads<number>();
    const query = createSharedQuery(read);
    mountReaders(query, 1);
    await settle();
    render(() => {
      query.use({ read: "fresh" });
      return null;
    });
    expect(read).toHaveBeenCalledTimes(1);
    answers[0]?.resolve(1);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    answers[1]?.resolve(2);
    await vi.waitFor(() => expect(query.value()).toBe(2));
  });

  it("a reader that reads for itself is held without a read on mount", async () => {
    const read = vi.fn(async () => 1);
    const query = createSharedQuery(read);
    render(() => {
      const mountRead = query.use({ read: "none" });
      expect(mountRead()).toBe("landed");
      return null;
    });
    await settle();
    expect(read).not.toHaveBeenCalled();
    await query.load();
    expect(query.value()).toBe(1);
  });

  it("news while a read is out reads once more after it, however much news", async () => {
    const { read, answers } = heldReads<number>();
    const query = createSharedQuery(read);
    mountReaders(query, 1);
    // In the same tick as the read went out: that read may predate the news.
    query.invalidate();
    query.invalidate();
    await settle();
    query.invalidate();
    expect(read).toHaveBeenCalledTimes(1);
    answers[0]?.resolve(1);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(query.value()).toBe(1);
    answers[1]?.resolve(2);
    await vi.waitFor(() => expect(query.value()).toBe(2));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("a refresh resolves once a read sent after it has landed", async () => {
    const { read, answers } = heldReads<number>();
    const query = createSharedQuery(read);
    mountReaders(query, 1);
    await settle();
    let done = false;
    void query.refresh().then(() => {
      done = true;
    });
    answers[0]?.resolve(1);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(done).toBe(false);
    answers[1]?.resolve(2);
    await vi.waitFor(() => expect(done).toBe(true));
    expect(query.value()).toBe(2);
  });

  it("keeps the last value when a read fails, and says so until one lands", async () => {
    const { read, answers } = heldReads<number>();
    const query = createSharedQuery(read);
    mountReaders(query, 1);
    answers[0]?.resolve(1);
    await vi.waitFor(() => expect(query.value()).toBe(1));
    void query.refresh();
    const failure = new Error("502");
    answers[1]?.reject(failure);
    await vi.waitFor(() => expect(query.error()).toBe(failure));
    expect(query.value()).toBe(1);
    void query.refresh();
    answers[2]?.resolve(3);
    await vi.waitFor(() => expect(query.value()).toBe(3));
    expect(query.error()).toBeUndefined();
  });

  it("tells no reader of a read that says the same", async () => {
    const { read, answers } = heldReads<{ readonly n: number }>();
    const query = createSharedQuery(read, { equals: (a, b) => a.n === b.n });
    mountReaders(query, 1);
    const first = { n: 1 };
    answers[0]?.resolve(first);
    await vi.waitFor(() => expect(query.value()).toBe(first));
    void query.refresh();
    answers[1]?.resolve({ n: 1 });
    await settle();
    expect(query.value()).toBe(first);
    void query.refresh();
    answers[2]?.resolve({ n: 2 });
    await vi.waitFor(() => expect(query.value()).toEqual({ n: 2 }));
  });

  it("tells each reader how its own mount read went, and each caller how its read went", async () => {
    const { read, answers } = heldReads<number>();
    const query = createSharedQuery(read);
    const reads: Array<() => string> = [];
    render(() => {
      reads.push(query.use());
      return null;
    });
    expect(reads[0]?.()).toBe("reading");
    answers[0]?.reject(new Error("502"));
    await vi.waitFor(() => expect(reads[0]?.()).toBe("failed"));
    const again = query.refresh();
    answers[1]?.resolve(1);
    expect(await again).toBe(true);
    // A landed read later does not rewrite how the mount read went.
    expect(reads[0]?.()).toBe("failed");
  });

  it("watches only while something reads it", async () => {
    const stop = vi.fn();
    const watch = vi.fn(() => stop);
    const query = createSharedQuery(async () => 1, { watch });
    const first = mountReaders(query, 2);
    expect(watch).toHaveBeenCalledTimes(1);
    expect(watch).toHaveBeenCalledWith(query);
    first.unmountReaders();
    expect(stop).toHaveBeenCalledTimes(1);
    mountReaders(query, 1);
    expect(watch).toHaveBeenCalledTimes(2);
  });

  it("forgets everything when the last reader goes, and a read still out lands nowhere", async () => {
    const { read, answers } = heldReads<string>();
    const query = createSharedQuery(read);
    const first = mountReaders(query, 1);
    answers[0]?.resolve("first account");
    await vi.waitFor(() => expect(query.value()).toBe("first account"));
    void query.refresh();
    first.unmountReaders();
    expect(query.value()).toBeUndefined();

    mountReaders(query, 1);
    // Not shared with the read the last reader left out.
    expect(read).toHaveBeenCalledTimes(3);
    answers[1]?.resolve("stale");
    await settle();
    expect(query.value()).toBeUndefined();
    answers[2]?.resolve("next account");
    await vi.waitFor(() => expect(query.value()).toBe("next account"));
  });

  it("reads nothing while nobody reads it", async () => {
    const read = vi.fn(async () => 1);
    const query = createSharedQuery(read);
    query.invalidate();
    await query.refresh();
    await query.load();
    await settle();
    expect(read).not.toHaveBeenCalled();
    expect(query.value()).toBeUndefined();
  });

  it("a reset drops what is held and the read in flight", async () => {
    const { read, answers } = heldReads<number>();
    const query = createSharedQuery(read);
    mountReaders(query, 1);
    query.reset();
    void query.load();
    expect(read).toHaveBeenCalledTimes(2);
    answers[0]?.resolve(1);
    await settle();
    expect(query.value()).toBeUndefined();
    answers[1]?.resolve(2);
    await vi.waitFor(() => expect(query.value()).toBe(2));
  });
});
