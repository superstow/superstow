/**
 * The field a bridge's name is typed into, when approving one or renaming it:
 * the same length cap, and the same line under it saying what is wrong.
 */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { describe, expect, it } from "vitest";
import { BridgeNameField } from "@/components/primitives/BridgeNameField";
import { BRIDGE_LABEL_MAX } from "@/lib/bridges/label";

describe("BridgeNameField", () => {
  it("shows a visible label and a hint the field is described by", () => {
    render(() => (
      <BridgeNameField
        id="bridge-name"
        label="Name it"
        hint="How it is listed."
        value="laptop"
        onValue={() => {}}
      />
    ));
    const field = screen.getByLabelText("Name it");
    expect(field).toHaveValue("laptop");
    expect(field).toHaveAttribute("id", "bridge-name");
    expect(field).toHaveAttribute("maxlength", String(BRIDGE_LABEL_MAX * 2));
    expect(field).toHaveAttribute("autocomplete", "off");
    expect(field).toHaveAttribute("aria-invalid", "false");
    expect(field.getAttribute("aria-describedby")).toBe("bridge-name-hint");
    expect(screen.getByText("How it is listed.")).toHaveAttribute("id", "bridge-name-hint");
  });

  it("hands each edit to onValue", () => {
    render(() => {
      const [name, setName] = createSignal("laptop");
      return <BridgeNameField aria-label="Name for laptop" value={name()} onValue={setName} />;
    });
    const field = screen.getByLabelText("Name for laptop");
    fireEvent.input(field, { target: { value: "desk" } });
    expect(field).toHaveValue("desk");
  });

  it("will not take a visible label without the id it points at", () => {
    // Checked by the type: a label with no id would not be tied to the field.
    // @ts-expect-error label needs id
    const props: Parameters<typeof BridgeNameField>[0] = {
      label: "Name it",
      value: "",
      onValue: () => {},
    };
    expect(props.label).toBe("Name it");
  });

  it("swaps the hint for what is wrong, quietly unless asked to announce it", () => {
    render(() => (
      <BridgeNameField
        id="bridge-name"
        label="Name it"
        hint="How it is listed."
        value="   "
        onValue={() => {}}
      />
    ));
    const field = screen.getByLabelText("Name it");
    const problem = screen.getByTestId("bridge-name-problem");
    expect(problem).toHaveTextContent("Give the bridge a name.");
    expect(problem).not.toHaveAttribute("role");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field.getAttribute("aria-describedby")).toBe(problem.id);
    expect(screen.queryByText("How it is listed.")).toBeNull();
  });

  it("announces the problem when asked, and describes nothing while the name is fine", () => {
    render(() => {
      const [name, setName] = createSignal("laptop");
      return (
        <BridgeNameField announce aria-label="Name for laptop" value={name()} onValue={setName} />
      );
    });
    const field = screen.getByLabelText("Name for laptop");
    expect(field).not.toHaveAttribute("aria-describedby");
    fireEvent.input(field, { target: { value: "" } });
    const problem = screen.getByTestId("bridge-name-problem");
    expect(problem).toHaveAttribute("role", "alert");
    expect(field.getAttribute("aria-describedby")).toBe(problem.id);
  });

  it("puts what it is given beside the field, on its row", () => {
    render(() => (
      <BridgeNameField
        aria-label="Name for laptop"
        value="laptop"
        onValue={() => {}}
        beside={<button type="button">Save</button>}
      />
    ));
    const field = screen.getByLabelText("Name for laptop");
    expect(field.parentElement).toContainElement(screen.getByRole("button", { name: "Save" }));
  });
});
