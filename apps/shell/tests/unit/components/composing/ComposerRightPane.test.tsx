import { fireEvent, render, screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { ComposerRightPane } from "@/components/composing/ComposerRightPane";
import { chooseOption, selectedLabel } from "../../../support/select";

function setup(overrides: Partial<Parameters<typeof ComposerRightPane>[0]> = {}) {
  const props = {
    targetModel: "Claude Sonnet 4.6",
    wrapperFormat: "xml" as const,
    contextWindow: 200000,
    tokenBudgetWarnAt: 80,
    tags: ["remstow", "spec"],
    onWrapperFormatChange: vi.fn(),
    onTargetModelChange: vi.fn(),
    onContextWindowChange: vi.fn(),
    onWarnAtChange: vi.fn(),
    onTagsChange: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  render(() => <ComposerRightPane {...props} />);
  return props;
}

describe("ComposerRightPane", () => {
  it("renders the five composer-schema fields with type locked to composer", () => {
    setup();
    const type = screen.getByDisplayValue("composer") as HTMLInputElement;
    expect(type.readOnly).toBe(true);
    expect((screen.getByTestId("composer-field-target-model") as HTMLInputElement).value).toBe(
      "Claude Sonnet 4.6",
    );
    expect(selectedLabel("composer-field-wrapper-format")).toBe("xml");
    expect((screen.getByTestId("composer-field-context-window") as HTMLInputElement).value).toBe(
      "200000",
    );
    expect((screen.getByTestId("composer-field-warn-at") as HTMLInputElement).value).toBe("80");
    expect((screen.getByTestId("composer-field-tags") as HTMLInputElement).value).toBe(
      "remstow, spec",
    );
  });

  it("fires onTargetModelChange on edit", () => {
    const props = setup();
    const input = screen.getByTestId("composer-field-target-model") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "GPT-5" } });
    expect(props.onTargetModelChange).toHaveBeenCalledWith("GPT-5");
  });

  it("fires onWrapperFormatChange when the format is chosen", async () => {
    const props = setup();
    await chooseOption("composer-field-wrapper-format", "markdown");
    expect(props.onWrapperFormatChange).toHaveBeenCalledWith("markdown");
  });

  it("fires onTagsChange with the raw comma-separated value", () => {
    const props = setup();
    const input = screen.getByTestId("composer-field-tags") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "a, b, c" } });
    expect(props.onTagsChange).toHaveBeenCalledWith("a, b, c");
  });

  it("invokes onClose from the collapse control", () => {
    const props = setup();
    fireEvent.click(screen.getByLabelText("Collapse pane"));
    expect(props.onClose).toHaveBeenCalled();
  });
});
