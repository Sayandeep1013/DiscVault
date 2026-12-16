import { describe, expect, it } from "vitest";
import { emptySelection, reduceSelection, type SelectionState } from "../src/lib/selection";

const order = ["a", "b", "c", "d", "e"];
const run = (s: SelectionState, ...actions: Parameters<typeof reduceSelection>[1][]) =>
  actions.reduce((st, a) => reduceSelection(st, a, order), s);
const ids = (s: SelectionState) => [...s.selected].sort();

describe("reduceSelection", () => {
  it("a plain click selects only that item and sets the anchor", () => {
    const s = run(emptySelection, { type: "click", id: "b" }, { type: "click", id: "d" });
    expect(ids(s)).toEqual(["d"]);
    expect(s.anchor).toBe("d");
    expect(s.focus).toBe("d");
  });

  it("Ctrl+click adds and removes", () => {
    const s = run(emptySelection, { type: "click", id: "a" }, { type: "click", id: "c", ctrl: true }, { type: "click", id: "a", ctrl: true });
    expect(ids(s)).toEqual(["c"]);
  });

  it("Shift+click selects the range from the anchor, in display order, either direction", () => {
    let s = run(emptySelection, { type: "click", id: "b" }, { type: "click", id: "d", shift: true });
    expect(ids(s)).toEqual(["b", "c", "d"]);
    // the anchor stays, so a second Shift+click re-draws the range
    s = run(s, { type: "click", id: "a", shift: true });
    expect(ids(s)).toEqual(["a", "b"]);
  });

  it("Ctrl+Shift+click adds a range to what is selected", () => {
    const s = run(emptySelection, { type: "click", id: "a" }, { type: "click", id: "d", ctrl: true }, { type: "click", id: "e", ctrl: true, shift: true });
    expect(ids(s)).toEqual(["a", "d", "e"]);
  });

  it("a checkbox toggles like Ctrl+click", () => {
    const s = run(emptySelection, { type: "toggle", id: "b" }, { type: "toggle", id: "c" }, { type: "toggle", id: "b" });
    expect(ids(s)).toEqual(["c"]);
  });

  it("arrows select the new item; Shift extends; Ctrl only moves focus", () => {
    let s = run(emptySelection, { type: "click", id: "b" }, { type: "move", to: "c" });
    expect(ids(s)).toEqual(["c"]);
    s = run(s, { type: "move", to: "d", shift: true }, { type: "move", to: "e", shift: true });
    expect(ids(s)).toEqual(["c", "d", "e"]);
    s = run(s, { type: "move", to: "a", ctrl: true });
    expect(ids(s)).toEqual(["c", "d", "e"]);
    expect(s.focus).toBe("a");
    s = run(s, { type: "space" });
    expect(ids(s)).toEqual(["a", "c", "d", "e"]);
  });

  it("all and clear", () => {
    const s = run(emptySelection, { type: "all" });
    expect(ids(s)).toEqual(order);
    expect(ids(run(s, { type: "clear" }))).toEqual([]);
  });
});
