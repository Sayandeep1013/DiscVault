import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Button, ToastProvider, useToast } from "../src";

function Trigger({ onUndo }: { onUndo: () => void }) {
  const { show } = useToast();
  return (
    <Button
      onClick={() => show({ message: "2 items moved to Trash", icon: "trash", action: { label: "Undo", onClick: onUndo }, duration: 3000 })}
    >
      Delete
    </Button>
  );
}

describe("Toast", () => {
  it("announces, offers its action, and leaves after its time", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const onUndo = vi.fn();
      render(
        <ToastProvider>
          <Trigger onUndo={onUndo} />
        </ToastProvider>
      );
      await user.click(screen.getByRole("button", { name: "Delete" }));
      expect(screen.getByRole("status")).toHaveTextContent("2 items moved to Trash");
      expect(screen.getByRole("region", { name: "Notifications" })).toHaveTextContent("2 items moved to Trash");
      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(onUndo).toHaveBeenCalledOnce();
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Delete" }));
      expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(3500);
      });
      expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
