import { fireEvent, render, screen } from "@solidjs/testing-library";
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

  it("keeps the room while another stack still shows", () => {
    stackHeight(60);
    const [first, setFirst] = createSignal<ToastItem[]>([
      { id: "a", message: "One", durationMs: Infinity },
    ]);
    render(() => (
      <>
        <ToastStack toasts={first()} onDismiss={() => {}} />
        <ToastStack
          toasts={[{ id: "b", message: "Two", durationMs: Infinity }]}
          onDismiss={() => {}}
        />
      </>
    ));
    setFirst([]);
    expect(room()).toBe("68px");
  });
});
