import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { createRoot, createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToastStack, type ToastItem, ToastStack } from "@/components/primitives/Toast";

describe("ToastStack", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("renders nothing when the list is empty", () => {
    render(() => <ToastStack toasts={[]} onDismiss={() => {}} />);
    expect(screen.queryByTestId("toast-stack")).not.toBeInTheDocument();
  });

  it("renders one toast with message + dismiss control", () => {
    const onDismiss = vi.fn();
    render(() => (
      <ToastStack
        toasts={[{ id: "t1", message: "Pairing revoked", durationMs: Infinity }]}
        onDismiss={onDismiss}
      />
    ));
    expect(screen.getByText("Pairing revoked")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Dismiss/ }));
    expect(onDismiss).toHaveBeenCalledWith("t1");
  });

  it("auto-dismisses after durationMs", () => {
    const onDismiss = vi.fn();
    render(() => (
      <ToastStack
        toasts={[{ id: "t1", message: "Auto bye", durationMs: 1000 }]}
        onDismiss={onDismiss}
      />
    ));
    expect(onDismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1100);
    expect(onDismiss).toHaveBeenCalledWith("t1");
  });

  it("renders action button + fires both onAct and onDismiss", () => {
    const onAct = vi.fn();
    const onDismiss = vi.fn();
    render(() => (
      <ToastStack
        toasts={[
          {
            id: "t1",
            message: "Accepted",
            durationMs: Infinity,
            action: { label: "Undo", onAct },
          },
        ]}
        onDismiss={onDismiss}
      />
    ));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onAct).toHaveBeenCalledOnce();
    expect(onDismiss).toHaveBeenCalledWith("t1");
  });

  it("Infinity duration pins the toast", () => {
    const onDismiss = vi.fn();
    render(() => (
      <ToastStack
        toasts={[{ id: "t1", message: "Pinned", durationMs: Infinity }]}
        onDismiss={onDismiss}
      />
    ));
    vi.advanceTimersByTime(60_000);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("renders multiple toasts and dismisses them independently", () => {
    const onDismiss = vi.fn();
    render(() => (
      <ToastStack
        toasts={[
          { id: "a", message: "Alpha", durationMs: Infinity },
          { id: "b", message: "Bravo", durationMs: Infinity },
        ]}
        onDismiss={onDismiss}
      />
    ));
    const dismisses = screen.getAllByRole("button", { name: /Dismiss/ });
    expect(dismisses.length).toBe(2);
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("Bravo")).toBeInTheDocument();
    // Click the second dismiss button — that one should fire for "b".
    dismisses[1]?.click();
    expect(onDismiss).toHaveBeenCalledWith("b");
    expect(onDismiss).not.toHaveBeenCalledWith("a");
  });
});

describe("createToastStack controller", () => {
  it("push returns the id and dismiss removes the toast", () => {
    createRoot((dispose) => {
      const ctrl = createToastStack();
      const id = ctrl.push({ message: "hello" });
      expect(typeof id).toBe("string");
      expect(ctrl.toasts()).toHaveLength(1);
      expect(ctrl.toasts()[0]?.message).toBe("hello");
      ctrl.dismiss(id);
      expect(ctrl.toasts()).toHaveLength(0);
      dispose();
    });
  });

  it("push honours a caller-provided id", () => {
    createRoot((dispose) => {
      const ctrl = createToastStack();
      const id = ctrl.push({ id: "fixed-id", message: "hi" });
      expect(id).toBe("fixed-id");
      dispose();
    });
  });
});

/**
 * A toast sits over the bottom of the screen. On a phone it spans nearly the
 * whole width, so whatever the page shows there (the Approve button on
 * /connect, the last button in Settings) was under it and a tap landed on the
 * toast. The stack publishes the room it takes as `--toast-room` on the root,
 * so the page can leave that room free.
 */
describe("ToastStack room", () => {
  const room = () => document.documentElement.style.getPropertyValue("--toast-room");
  let resize: Array<() => void> = [];

  beforeEach(() => {
    resize = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private cb: () => void) {}
        observe() {
          resize.push(this.cb);
        }
        disconnect() {
          resize = resize.filter((cb) => cb !== this.cb);
        }
        unobserve() {}
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stackHeight(px: number) {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const h = this.dataset.testid === "toast-stack" ? px : 0;
      return { top: 0, bottom: h, left: 0, right: 0, width: 0, height: h, x: 0, y: 0 } as DOMRect;
    });
  }

  it("claims its height, plus a gap, while a toast shows and gives it back after", () => {
    stackHeight(60);
    const [toasts, setToasts] = createSignal<ToastItem[]>([
      { id: "v", message: "A new version is ready.", durationMs: Infinity },
    ]);
    render(() => <ToastStack toasts={toasts()} onDismiss={() => {}} />);
    expect(room()).toBe("68px");

    setToasts([]);
    expect(room()).toBe("");
  });

  it("follows the stack as it grows", () => {
    stackHeight(60);
    render(() => (
      <ToastStack
        toasts={[{ id: "v", message: "One", durationMs: Infinity }]}
        onDismiss={() => {}}
      />
    ));
    stackHeight(120);
    for (const cb of resize) cb();
    expect(room()).toBe("128px");
  });
});

/**
 * Every surface pushes to one store, shown by one stack at the app's root (the
 * suite's setup mounts it, as the app does). Two surfaces' toasts used to sit in
 * separate stacks in the same corner, one drawn over the other.
 */
describe("the app's one toast stack", () => {
  const messages = () => screen.queryAllByTestId("toast").map((t) => t.textContent ?? "");

  /** A surface on its own owner, as a component would hold one. */
  function surface() {
    return createRoot((dispose) => ({ ...createToastStack(), dispose }));
  }

  it("shows every surface's toasts in one stack, in the order they came", () => {
    const bar = surface();
    const explorer = surface();
    bar.push({ message: "First", durationMs: Infinity });
    explorer.push({ message: "Second", durationMs: Infinity });
    bar.push({ message: "Third", durationMs: Infinity });
    expect(screen.getAllByTestId("toast-stack")).toHaveLength(1);
    expect(messages().map((m) => m.match(/First|Second|Third/)?.[0])).toEqual([
      "First",
      "Second",
      "Third",
    ]);
    bar.dispose();
    explorer.dispose();
    expect(screen.queryByTestId("toast-stack")).not.toBeInTheDocument();
  });

  it("takes a surface's toasts away when the surface goes, and keeps the others", () => {
    const app = surface();
    const panel = surface();
    app.push({ message: "A new version is ready.", durationMs: Infinity });
    panel.push({ message: "Accepted.", durationMs: Infinity });
    expect(messages()).toHaveLength(2);
    panel.dispose();
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toContain("A new version is ready.");
    expect(app.toasts()).toHaveLength(1);
    app.dispose();
  });

  it("removes a toast from its surface when it is dismissed in the stack", () => {
    const panel = surface();
    panel.push({ message: "Kept where it is.", durationMs: Infinity });
    fireEvent.click(screen.getByRole("button", { name: /Dismiss/ }));
    expect(panel.toasts()).toHaveLength(0);
    expect(screen.queryByTestId("toast")).not.toBeInTheDocument();
    panel.dispose();
  });

  // An action that settles after its screen has gone (an accept the server
  // answers once the person has left the queue) must not toast on the next
  // screen: its toast, and its Undo, belonged to the one that went.
  it("shows nothing a surface pushes after it has gone", () => {
    const panel = surface();
    panel.dispose();
    panel.push({ message: "Accepted.", durationMs: Infinity });
    expect(screen.queryByTestId("toast")).not.toBeInTheDocument();
  });

  // The stack's own dismissals (the X, the timer, after an action) take the
  // one toast they belong to, even where another surface used the same id.
  it("dismissing one toast in the stack leaves another surface's toast with the same id", () => {
    const one = surface();
    const two = surface();
    one.push({ id: "same", message: "One", durationMs: Infinity });
    two.push({ id: "same", message: "Two", durationMs: Infinity });
    const [first] = screen.getAllByTestId("toast");
    fireEvent.click(within(first as HTMLElement).getByRole("button", { name: /Dismiss/ }));
    expect(one.toasts()).toHaveLength(0);
    expect(two.toasts()).toHaveLength(1);
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toContain("Two");
    one.dispose();
    two.dispose();
  });

  it("a surface's dismiss leaves another surface's toast alone", () => {
    const one = surface();
    const two = surface();
    one.push({ id: "same", message: "One", durationMs: Infinity });
    two.push({ id: "same", message: "Two", durationMs: Infinity });
    one.dismiss("same");
    expect(one.toasts()).toHaveLength(0);
    expect(two.toasts()).toHaveLength(1);
    one.dispose();
    two.dispose();
  });
});
