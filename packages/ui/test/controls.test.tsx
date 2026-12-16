import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  Breadcrumbs,
  Button,
  Checkbox,
  IconButton,
  PiecesStrip,
  ProgressBar,
  SearchField,
  SegmentedControl,
  StatusPill,
  Stepper,
  Switch,
} from "../src";

describe("Button", () => {
  it("exposes its shortcut and shows the reason it is disabled", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <>
        <Button variant="primary" icon="upload" keys="Ctrl+U" showKeys onClick={onClick}>
          Upload
        </Button>
        <Button variant="danger" disabled disabledReason="Only Rohit Das can delete this" onClick={onClick}>
          Delete
        </Button>
      </>
    );
    const upload = screen.getByRole("button", { name: /Upload/ });
    expect(upload).toHaveAttribute("aria-keyshortcuts", "Control+U");
    await user.click(upload);
    expect(onClick).toHaveBeenCalledTimes(1);
    const del = screen.getByRole("button", { name: "Delete" });
    expect(del).toHaveAttribute("aria-disabled", "true");
    await user.click(del);
    expect(onClick).toHaveBeenCalledTimes(1);
    upload.focus();
    await user.tab();
    expect(del).toHaveFocus(); // still focusable, so the reason can be read
    expect(screen.getByRole("tooltip")).toHaveTextContent("Only Rohit Das can delete this");
    expect(del).toHaveAccessibleDescription("Only Rohit Das can delete this");
  });

  it("an icon button is named by its label and shows it with the key on focus", async () => {
    const user = userEvent.setup();
    render(<IconButton icon="details" label="Details" keys="Ctrl+I" pressed={false} />);
    await user.tab();
    const btn = screen.getByRole("button", { name: "Details" });
    expect(btn).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("tooltip")).toHaveTextContent(/Details.*Ctrl.*I/);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });
});

describe("form controls", () => {
  it("Switch toggles with click, Space and its label", async () => {
    const user = userEvent.setup();
    function S() {
      const [on, setOn] = useState(false);
      return <Switch checked={on} onChange={setOn} label="Start with Windows" description="Opens in the tray" />;
    }
    render(<S />);
    const sw = screen.getByRole("switch", { name: "Start with Windows" });
    expect(sw).toHaveAccessibleDescription("Opens in the tray");
    await user.click(sw);
    expect(sw).toHaveAttribute("aria-checked", "true");
    await user.keyboard(" ");
    expect(sw).toHaveAttribute("aria-checked", "false");
    await user.click(screen.getByText("Start with Windows"));
    expect(sw).toHaveAttribute("aria-checked", "true");
  });

  it("Checkbox supports mixed", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Checkbox checked="mixed" onChange={onChange} label="All files" />);
    const cb = screen.getByRole("checkbox", { name: "All files" }) as HTMLInputElement;
    expect(cb.indeterminate).toBe(true);
    await user.click(cb);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("SegmentedControl is a radio group that the arrows move through", async () => {
    const user = userEvent.setup();
    function S() {
      const [v, setV] = useState("light");
      return (
        <SegmentedControl
          label="Theme"
          value={v}
          onChange={setV}
          options={[
            { value: "light", label: "Light", icon: "sun" },
            { value: "dark", label: "Dark", icon: "moon" },
            { value: "system", label: "System", icon: "monitor" },
          ]}
        />
      );
    }
    render(<S />);
    expect(screen.getByRole("radiogroup", { name: "Theme" })).toBeInTheDocument();
    await user.tab();
    expect(screen.getByRole("radio", { name: "Light" })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: "Dark" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Dark" })).toHaveFocus();
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(screen.getByRole("radio", { name: "System" })).toBeChecked();
  });

  it("Stepper is a spinbutton with arrows, Home and End, within its limits", async () => {
    const user = userEvent.setup();
    function S() {
      const [v, setV] = useState(3);
      return <Stepper label="Parallel uploads" value={v} onChange={setV} min={1} max={8} />;
    }
    render(<S />);
    const sb = screen.getByRole("spinbutton", { name: "Parallel uploads" });
    sb.focus();
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(sb).toHaveAttribute("aria-valuenow", "5");
    await user.keyboard("{End}{ArrowUp}");
    expect(sb).toHaveAttribute("aria-valuenow", "8");
    expect(screen.getByRole("button", { name: "Increase Parallel uploads" })).toBeDisabled();
    await user.keyboard("{Home}");
    expect(sb).toHaveAttribute("aria-valuenow", "1");
    await user.click(screen.getByRole("button", { name: "Increase Parallel uploads" }));
    expect(sb).toHaveAttribute("aria-valuenow", "2");
  });

  it("SearchField: Escape clears, the clear button clears and refocuses", async () => {
    const user = userEvent.setup();
    function S() {
      const [q, setQ] = useState("");
      return <SearchField value={q} onChange={setQ} placeholder="Search this folder" keys="Ctrl+F" />;
    }
    render(<S />);
    const input = screen.getByRole("searchbox", { name: "Search this folder" });
    await user.type(input, "session");
    expect(input).toHaveValue("session");
    await user.keyboard("{Escape}");
    expect(input).toHaveValue("");
    await user.type(input, "act");
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
  });
});

describe("Breadcrumbs", () => {
  const items = [
    { id: "root", label: "Sayan's vault" },
    { id: "series", label: "The Series" },
    { id: "b1", label: "Book 1" },
    { id: "s1", label: "Session 1" },
    { id: "a1", label: "Act 1" },
  ];

  it("marks the current folder, folds the middle into a menu, and navigates", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    render(<Breadcrumbs items={items} onNavigate={onNavigate} maxVisible={4} />);
    const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(nav).toBeInTheDocument();
    expect(screen.getByText("Act 1").closest("[aria-current]")).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("button", { name: "The Series" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "2 more folders" }));
    await user.click(screen.getByRole("menuitem", { name: "The Series" }));
    expect(onNavigate).toHaveBeenCalledWith("series");
    await user.click(screen.getByRole("button", { name: "Sayan's vault" }));
    expect(onNavigate).toHaveBeenLastCalledWith("root");
  });

  it("Alt+D turns it into a location field; Enter submits, Escape cancels", async () => {
    const user = userEvent.setup();
    const onSubmitPath = vi.fn();
    render(<Breadcrumbs items={items.slice(0, 3)} onNavigate={() => {}} editable onSubmitPath={onSubmitPath} />);
    await user.keyboard("{Alt>}d{/Alt}");
    const field = screen.getByRole("textbox", { name: "Location" });
    expect(field).toHaveValue("Sayan's vault / The Series / Book 1");
    expect(field).toHaveFocus();
    await user.clear(field);
    await user.type(field, "Sayan's vault / Photos{Enter}");
    expect(onSubmitPath).toHaveBeenCalledWith("Sayan's vault / Photos");
    expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toBeInTheDocument();
    await user.keyboard("{Alt>}d{/Alt}");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: "Location" })).not.toBeInTheDocument();
  });
});

describe("pieces", () => {
  it("PiecesStrip draws a reel up to its max, counted in tens, and describes the rest", () => {
    render(<PiecesStrip total={69} max={60} />);
    const strip = screen.getByRole("img", { name: "69 pieces" });
    expect(strip.querySelectorAll("i")).toHaveLength(60);
    expect(strip.querySelectorAll(".dv-strip__leader")).toHaveLength(1);
    expect(strip.querySelectorAll("i[data-group]")).toHaveLength(6);
    // A longer reel fades out instead of printing "+9"; the label and the count beside it say the rest.
    expect(strip).toHaveClass("is-cut");
    expect(strip).toHaveTextContent("");
  });

  it("PiecesStrip as a contact sheet: rows of twenty, labelled by their first piece", () => {
    render(<PiecesStrip variant="map" total={45} />);
    const sheet = screen.getByRole("img", { name: "45 pieces" });
    const rows = sheet.querySelectorAll(".dv-strip__row");
    expect(rows).toHaveLength(3);
    expect([...rows].map((r) => r.querySelector(".dv-strip__n")?.textContent)).toEqual(["1", "21", "41"]);
    expect(rows[2]?.querySelectorAll("i")).toHaveLength(5);
  });

  it("PiecesStrip in motion counts done and failed pieces", () => {
    render(<PiecesStrip states={["done", "done", "active", "pending", "failed"]} />);
    const strip = screen.getByRole("img", { name: "2 of 5 pieces done, 1 failed" });
    expect(strip.querySelector('i[data-s="active"]')).not.toBeNull();
  });

  it("ProgressBar fills by pieces and reports them", () => {
    const { container } = render(<ProgressBar label="Act 3.mp4" done={22} total={69} />);
    const bar = screen.getByRole("progressbar", { name: "Act 3.mp4" });
    expect(bar).toHaveAttribute("aria-valuenow", "32");
    expect(bar).toHaveAttribute("aria-valuetext", "22 of 69 pieces");
    expect(container.querySelectorAll("i.is-filled")).toHaveLength(22);
  });

  it("StatusPill says Connecting… while the server wakes", () => {
    render(<StatusPill status="connecting" detail="showing saved files" />);
    expect(screen.getByRole("status")).toHaveTextContent("Connecting…showing saved files");
  });
});

describe("Breadcrumbs: editing the path", () => {
  const trail = [
    { id: "root", label: "Sayan's vault" },
    { id: "series", label: "The Series" },
  ];

  it("has a visible “Type a location” button, takes another key, and a click on blank space doesn't edit", async () => {
    const user = userEvent.setup();
    render(<Breadcrumbs items={trail} onNavigate={() => {}} editable editKeys="F4" onSubmitPath={() => {}} />);
    await user.click(screen.getByRole("navigation", { name: "Breadcrumb" }));
    expect(screen.queryByRole("textbox", { name: "Location" })).not.toBeInTheDocument();
    await user.keyboard("{Alt>}d{/Alt}");
    expect(screen.queryByRole("textbox", { name: "Location" })).not.toBeInTheDocument();
    await user.keyboard("{F4}");
    expect(screen.getByRole("textbox", { name: "Location" })).toHaveFocus();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Type a location" }));
    expect(screen.getByRole("textbox", { name: "Location" })).toHaveValue("Sayan's vault / The Series");
  });
});
