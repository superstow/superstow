import { fireEvent, render, screen } from "@solidjs/testing-library";
import { createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToastStack, ToastStack } from "@/components/primitives/Toast";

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
