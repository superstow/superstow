import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { ComposerHeader } from "@/components/composing/ComposerHeader";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Frontmatter, NoteMetadata } from "@/lib/api/types";

function makeMeta(overrides: Partial<NoteMetadata> = {}): NoteMetadata {
  return {
    note_id: "composer-abcd",
    type: "composer",
    title_ciphertext: "",
    path: null,
    frontmatter: {},
    structure: null,
    created_at: "2026-05-19T00:00:00Z",
    updated_at: "2026-05-19T00:00:00Z",
    deleted_at: null,
    ...overrides,
  };
}

describe("ComposerHeader", () => {
  // biome-ignore lint/suspicious/noExplicitAny: vi spy generics
  let patchSpy: any;
  let onMetadataChanged: Mock<() => void>;

  beforeEach(() => {
    patchSpy = vi.spyOn(api.notes, "updateMetadata").mockResolvedValue(makeMeta());
    onMetadataChanged = vi.fn<() => void>();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders the fallback name when path is null and 'no target model'", () => {
    render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
    expect(screen.getByTestId("composer-crumb-name")).toHaveTextContent("Composer abcd");
    expect(screen.getByTestId("composer-name-h2")).toHaveTextContent("Composer abcd");
    expect(screen.getByTestId("composer-target-model")).toHaveTextContent("no target model");
  });

  it("uses the trailing path segment as the displayed name", () => {
    render(() => (
      <ComposerHeader
        meta={makeMeta({ path: "prompts/code-review" })}
        onMetadataChanged={onMetadataChanged}
      />
    ));
    expect(screen.getByTestId("composer-name-h2")).toHaveTextContent("code-review");
  });

  it("shows the current target_model when set", () => {
    render(() => (
      <ComposerHeader
        meta={makeMeta({ frontmatter: { target_model: "Claude Sonnet 4.6" } })}
        onMetadataChanged={onMetadataChanged}
      />
    ));
    expect(screen.getByTestId("composer-target-model")).toHaveTextContent(
      "target: Claude Sonnet 4.6",
    );
  });

  describe("name editing", () => {
    it("clicking the h2 opens an input pre-filled with the current path", () => {
      render(() => (
        <ComposerHeader
          meta={makeMeta({ path: "prompts/foo" })}
          onMetadataChanged={onMetadataChanged}
        />
      ));
      fireEvent.click(screen.getByTestId("composer-name-h2"));
      const input = screen.getByTestId("composer-name-input") as HTMLInputElement;
      expect(input.value).toBe("prompts/foo");
    });

    it("Enter commits the new path via updateMetadata and notifies the parent", async () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      fireEvent.click(screen.getByTestId("composer-name-h2"));
      const input = screen.getByTestId("composer-name-input") as HTMLInputElement;
      fireEvent.input(input, { target: { value: "my-new-prompt" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() =>
        expect(patchSpy).toHaveBeenCalledWith("composer-abcd", { path: "my-new-prompt" }),
      );
      await waitFor(() => expect(onMetadataChanged).toHaveBeenCalled());
    });

    it("Escape cancels and does not call updateMetadata", () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      fireEvent.click(screen.getByTestId("composer-name-h2"));
      const input = screen.getByTestId("composer-name-input") as HTMLInputElement;
      fireEvent.input(input, { target: { value: "abandoned" } });
      fireEvent.keyDown(input, { key: "Escape" });
      expect(patchSpy).not.toHaveBeenCalled();
      expect(screen.queryByTestId("composer-name-input")).toBeNull();
    });

    it("empty input commits null path (move to Unfiled)", async () => {
      render(() => (
        <ComposerHeader
          meta={makeMeta({ path: "old-name" })}
          onMetadataChanged={onMetadataChanged}
        />
      ));
      fireEvent.click(screen.getByTestId("composer-name-h2"));
      const input = screen.getByTestId("composer-name-input") as HTMLInputElement;
      fireEvent.input(input, { target: { value: "  " } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(patchSpy).toHaveBeenCalledWith("composer-abcd", { path: null }));
    });

    it("no-op commit when path is unchanged", () => {
      render(() => (
        <ComposerHeader meta={makeMeta({ path: "same" })} onMetadataChanged={onMetadataChanged} />
      ));
      fireEvent.click(screen.getByTestId("composer-name-h2"));
      const input = screen.getByTestId("composer-name-input") as HTMLInputElement;
      fireEvent.keyDown(input, { key: "Enter" });
      expect(patchSpy).not.toHaveBeenCalled();
    });

    it("shows a validation error for an invalid path (`..`)", async () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      fireEvent.click(screen.getByTestId("composer-name-h2"));
      const input = screen.getByTestId("composer-name-input") as HTMLInputElement;
      fireEvent.input(input, { target: { value: "../escape" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(screen.getByTestId("composer-header-error")).toBeInTheDocument());
      expect(patchSpy).not.toHaveBeenCalled();
    });

    it("surfaces an API error from updateMetadata inline", async () => {
      patchSpy.mockRejectedValueOnce(
        new ApiErrorResponse(409, { code: "conflict", message: "path conflict" }),
      );
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      fireEvent.click(screen.getByTestId("composer-name-h2"));
      const input = screen.getByTestId("composer-name-input") as HTMLInputElement;
      fireEvent.input(input, { target: { value: "new-name" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() =>
        expect(screen.getByTestId("composer-header-error")).toHaveTextContent("path conflict"),
      );
      expect(onMetadataChanged).not.toHaveBeenCalled();
    });
  });

  describe("target_model editing", () => {
    it("clicking the target_model badge opens an input pre-filled with the current value", () => {
      render(() => (
        <ComposerHeader
          meta={makeMeta({ frontmatter: { target_model: "GPT-5" } })}
          onMetadataChanged={onMetadataChanged}
        />
      ));
      fireEvent.click(screen.getByTestId("composer-target-model"));
      const input = screen.getByTestId("composer-target-model-input") as HTMLInputElement;
      expect(input.value).toBe("GPT-5");
    });

    it("Enter commits the new target_model into frontmatter", async () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      fireEvent.click(screen.getByTestId("composer-target-model"));
      const input = screen.getByTestId("composer-target-model-input") as HTMLInputElement;
      fireEvent.input(input, { target: { value: "Claude Sonnet 4.6" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() =>
        expect(patchSpy).toHaveBeenCalledWith("composer-abcd", {
          frontmatter: { target_model: "Claude Sonnet 4.6" },
        }),
      );
    });

    it("clearing the input drops the target_model key from frontmatter", async () => {
      const fm: Frontmatter = { target_model: "old-model", tags: ["x", "y"] };
      render(() => (
        <ComposerHeader
          meta={makeMeta({ frontmatter: fm })}
          onMetadataChanged={onMetadataChanged}
        />
      ));
      fireEvent.click(screen.getByTestId("composer-target-model"));
      const input = screen.getByTestId("composer-target-model-input") as HTMLInputElement;
      fireEvent.input(input, { target: { value: "" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
      const call = patchSpy.mock.calls[0] as [string, { frontmatter: Frontmatter }];
      expect(call[1].frontmatter).toEqual({ tags: ["x", "y"] });
      expect("target_model" in call[1].frontmatter).toBe(false);
    });

    it("does not fire a second PATCH on double-Enter while the first is in flight", async () => {
      // Hold the first call pending so we can attempt a second commit.
      let resolveFirst: ((value: NoteMetadata) => void) | undefined;
      patchSpy.mockImplementationOnce(
        () =>
          new Promise<NoteMetadata>((res) => {
            resolveFirst = res;
          }),
      );
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      fireEvent.click(screen.getByTestId("composer-name-h2"));
      const input = screen.getByTestId("composer-name-input") as HTMLInputElement;
      fireEvent.input(input, { target: { value: "first-name" } });
      fireEvent.keyDown(input, { key: "Enter" });
      // Second Enter while first is pending must be a no-op.
      fireEvent.keyDown(input, { key: "Enter" });
      expect(patchSpy).toHaveBeenCalledTimes(1);
      resolveFirst?.(makeMeta({ path: "first-name" }));
      await waitFor(() => expect(onMetadataChanged).toHaveBeenCalledTimes(1));
    });

    it("Escape cancels target_model edit without calling the API", () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      fireEvent.click(screen.getByTestId("composer-target-model"));
      const input = screen.getByTestId("composer-target-model-input") as HTMLInputElement;
      fireEvent.input(input, { target: { value: "abandoned" } });
      fireEvent.keyDown(input, { key: "Escape" });
      expect(patchSpy).not.toHaveBeenCalled();
    });
  });

  describe("⌘M focus-model registration", () => {
    it("registerFocusModel opens the inline target-model editor", async () => {
      let focusModel: (() => void) | undefined;
      render(() => (
        <ComposerHeader
          meta={makeMeta()}
          onMetadataChanged={onMetadataChanged}
          registerFocusModel={(fn) => {
            focusModel = fn;
          }}
        />
      ));
      expect(screen.queryByTestId("composer-target-model-input")).toBeNull();
      focusModel?.();
      await waitFor(() =>
        expect(screen.getByTestId("composer-target-model-input")).toBeInTheDocument(),
      );
    });
  });

  describe("settings disclosure", () => {
    it("is collapsed by default and opens on toggle, seeding fields from frontmatter", () => {
      render(() => (
        <ComposerHeader
          meta={makeMeta({
            frontmatter: { context_window: 128000, token_budget_warn_at: 70, tags: ["a", "b"] },
          })}
          onMetadataChanged={onMetadataChanged}
        />
      ));
      expect(screen.queryByTestId("composer-settings-panel")).toBeNull();
      fireEvent.click(screen.getByTestId("composer-settings-toggle"));
      expect(screen.getByTestId("composer-settings-panel")).toBeInTheDocument();
      expect((screen.getByTestId("composer-context-window-input") as HTMLInputElement).value).toBe(
        "128000",
      );
      expect((screen.getByTestId("composer-warn-at-input") as HTMLInputElement).value).toBe("70");
      expect((screen.getByTestId("composer-tags-input") as HTMLInputElement).value).toBe("a, b");
    });

    it("seeds defaults when frontmatter is empty", () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      fireEvent.click(screen.getByTestId("composer-settings-toggle"));
      expect((screen.getByTestId("composer-context-window-input") as HTMLInputElement).value).toBe(
        "200000",
      );
      expect((screen.getByTestId("composer-warn-at-input") as HTMLInputElement).value).toBe("80");
      expect((screen.getByTestId("composer-tags-input") as HTMLInputElement).value).toBe("");
    });

    function openSettings() {
      fireEvent.click(screen.getByTestId("composer-settings-toggle"));
    }
    function setField(testId: string, value: string) {
      fireEvent.input(screen.getByTestId(testId), { target: { value } });
    }
    function save() {
      fireEvent.click(screen.getByTestId("composer-settings-save"));
    }

    it("Save commits only the non-default override (context window) in one patch", async () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      openSettings();
      setField("composer-context-window-input", "128000");
      save();
      await waitFor(() =>
        expect(patchSpy).toHaveBeenCalledWith("composer-abcd", {
          frontmatter: { context_window: 128000 },
        }),
      );
      // Untouched defaults (warn-at 80, empty tags) are dropped, not pinned.
      expect(onMetadataChanged).toHaveBeenCalled();
    });

    it("Save writes all edited fields in a single patch (no multi-field clobber)", async () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      openSettings();
      setField("composer-context-window-input", "128000");
      setField("composer-warn-at-input", "70");
      setField("composer-tags-input", "code-review, daily");
      save();
      await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
      expect(patchSpy).toHaveBeenCalledWith("composer-abcd", {
        frontmatter: {
          context_window: 128000,
          token_budget_warn_at: 70,
          tags: ["code-review", "daily"],
        },
      });
    });

    it("rejects a negative context window without patching and flags the field", () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      openSettings();
      setField("composer-context-window-input", "-1");
      save();
      expect(patchSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId("composer-settings-error")).toBeInTheDocument();
      expect(screen.getByTestId("composer-context-window-input").getAttribute("aria-invalid")).toBe(
        "true",
      );
    });

    it("rejects a non-digit context window (1e3 / 0x10 are not accepted)", () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      openSettings();
      setField("composer-context-window-input", "1e3");
      save();
      expect(patchSpy).not.toHaveBeenCalled();
    });

    it("rejects an out-of-range warn-at without patching and flags the field", () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      openSettings();
      setField("composer-warn-at-input", "40");
      save();
      expect(patchSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId("composer-settings-error")).toHaveTextContent("Warn-at");
      expect(screen.getByTestId("composer-warn-at-input").getAttribute("aria-invalid")).toBe(
        "true",
      );
    });

    it("commits parsed tags (trimmed, de-duplicated) on Save", async () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      openSettings();
      setField("composer-tags-input", " x , y , x ");
      save();
      await waitFor(() =>
        expect(patchSpy).toHaveBeenCalledWith("composer-abcd", {
          frontmatter: { tags: ["x", "y"] },
        }),
      );
    });

    it("clears the context window key when emptied (reverts to default)", async () => {
      render(() => (
        <ComposerHeader
          meta={makeMeta({ frontmatter: { context_window: 128000 } })}
          onMetadataChanged={onMetadataChanged}
        />
      ));
      openSettings();
      setField("composer-context-window-input", "");
      save();
      await waitFor(() =>
        expect(patchSpy).toHaveBeenCalledWith("composer-abcd", { frontmatter: {} }),
      );
    });

    it("drop-if-default uses the supplied profile defaults, not the hardcoded baseline", async () => {
      // Profile default context window is 128000. Setting the field to
      // 128000 should DROP the key (inherit the profile default), while
      // 200000 (the hardcoded baseline, but NOT this profile's default)
      // should PERSIST as a genuine override.
      render(() => (
        <ComposerHeader
          meta={makeMeta()}
          defaults={{ wrapperFormat: "xml", contextWindow: 128000, tokenBudgetWarnAt: 80 }}
          onMetadataChanged={onMetadataChanged}
        />
      ));
      openSettings();
      // Seeds 128000 (the profile default). Change to 200000 → persists.
      setField("composer-context-window-input", "200000");
      save();
      await waitFor(() =>
        expect(patchSpy).toHaveBeenCalledWith("composer-abcd", {
          frontmatter: { context_window: 200000 },
        }),
      );
    });

    it("drops the key when the value equals the supplied profile default", async () => {
      render(() => (
        <ComposerHeader
          meta={makeMeta({ frontmatter: { context_window: 999 } })}
          defaults={{ wrapperFormat: "xml", contextWindow: 128000, tokenBudgetWarnAt: 80 }}
          onMetadataChanged={onMetadataChanged}
        />
      ));
      openSettings();
      setField("composer-context-window-input", "128000");
      save();
      await waitFor(() =>
        expect(patchSpy).toHaveBeenCalledWith("composer-abcd", { frontmatter: {} }),
      );
    });

    it("the toggle's aria-controls points at the panel region", () => {
      render(() => <ComposerHeader meta={makeMeta()} onMetadataChanged={onMetadataChanged} />);
      const toggle = screen.getByTestId("composer-settings-toggle");
      expect(toggle.getAttribute("aria-controls")).toBe("composer-settings-region");
      openSettings();
      expect(screen.getByTestId("composer-settings-panel").id).toBe("composer-settings-region");
    });
  });
});
