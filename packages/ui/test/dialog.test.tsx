import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Button, Dialog, TextField } from "../src";

function Harness({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Button onClick={() => setOpen(true)}>Rename</Button>
      <Button>Other</Button>
      <Dialog
        open={open}
        onClose={() => {
          onClose?.();
          setOpen(false);
        }}
        title="Rename file"
        description="The name others see in this drive."
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => setOpen(false)}>
              Rename
            </Button>
          </>
        }
      >
        <TextField label="Name" defaultValue="Act 1.mp4" selectStem />
      </Dialog>
    </div>
  );
}

describe("Dialog", () => {
  it("is a labelled modal dialog and moves focus to its first field", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Rename" }));
    const dlg = screen.getByRole("dialog", { name: "Rename file" });
    expect(dlg).toHaveAttribute("aria-modal", "true");
    expect(dlg).toHaveAccessibleDescription("The name others see in this drive.");
    const input = screen.getByLabelText("Name") as HTMLInputElement;
    expect(input).toHaveFocus();
    // selectStem: the name without its extension is selected, ready to type over
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("Act 1".length);
  });

  it("keeps Tab and Shift+Tab inside", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Rename" }));
    const dlg = screen.getByRole("dialog");
    for (let i = 0; i < 6; i++) {
      await user.tab();
      expect(dlg.contains(document.activeElement)).toBe(true);
    }
    // From the first control (the close button), Shift+Tab wraps to the last one.
    screen.getByRole("button", { name: "Close" }).focus();
    await user.tab({ shift: true });
    expect(dlg.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toHaveTextContent("Rename"); // wrapped to the last button
  });

  it("Escape closes it and focus goes straight back to the trigger", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    const trigger = screen.getByRole("button", { name: "Rename" });
    await user.click(trigger);
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
    // During the exit animation the dialog is still in the DOM, but inert and without focus.
    expect(trigger).toHaveFocus();
    const leaving = document.querySelector(".dv-dialog");
    if (leaving) {
      expect(leaving).toHaveAttribute("inert");
      expect(leaving.contains(document.activeElement)).toBe(false);
    }
  });

  it("closing from a footer button also returns focus, and the dialog unmounts", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(<Harness />);
      const trigger = screen.getByRole("button", { name: "Rename" });
      await user.click(trigger);
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(trigger).toHaveFocus();
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(document.querySelector(".dv-dialog")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("focus that escapes to the page is pulled back in", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Rename" }));
    act(() => {
      screen.getByRole("button", { name: "Other", hidden: true }).focus();
    });
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
  });
});
