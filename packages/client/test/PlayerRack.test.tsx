import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { PlayerRack } from "../app/components/PlayerRack";
import { wireLabel, wireName } from "../app/lib/wireName";
import { makeWire, resetIds } from "./fixtures";

describe("PlayerRack (#159 item 2)", () => {
  // "Yellow means yours" (DESIGN.md) — the private surface is the only one
  // painted --game-rack, so it must never share styling with any other view.
  it("distinguishes the local player's rack with the --game-rack background", () => {
    resetIds();
    const wires = [makeWire({ status: "hidden", value: "3" })];
    const { getByTestId } = render(
      <PlayerRack wires={wires} isLocal infoTokens={[]} />,
    );
    expect(getByTestId("player-rack").className).toContain("bg-game-rack");
  });

  it("does not tint an opponent's rack", () => {
    resetIds();
    const wires = [makeWire({ status: "hidden", value: null })];
    const { getByTestId } = render(
      <PlayerRack wires={wires} isLocal={false} infoTokens={[]} />,
    );
    expect(getByTestId("player-rack").className).not.toContain("bg-game-rack");
  });
});

describe("PlayerRack — C6 dense private state (#244)", () => {
  // jsdom does not lay out, so this asserts the mechanism, not the pixels.
  // Measured in a real engine at 360px with 12 wires: without `flex-wrap` the
  // tiles shrink to 23px (the 44x44 floor, halved) rather than overflowing;
  // with it, 2 rows and tiles back at 48px. The pixel check belongs in E2E.
  it.each([12, 25])("Given %i local wires, When the rack renders, Then every wire remains available in a wrapping rack", (count) => {
    resetIds();
    const wires = Array.from({ length: count }, (_, i) =>
      makeWire({ status: "hidden", value: String(i % 12 + 1), rackPosition: i + 1 }),
    );
    const { getByTestId } = render(
      <PlayerRack wires={wires} isLocal infoTokens={[]} />,
    );
    expect(getByTestId("player-rack").className).toContain("flex-wrap");
    expect(getByTestId("player-rack").querySelectorAll("button[data-wire-position]")).toHaveLength(count);
  });

  it.each([12, 25])("Given %i opponent wires, When the rack renders, Then every wire remains available in a wrapping rack", (count) => {
    resetIds();
    const wires = Array.from({ length: count }, (_, i) =>
      makeWire({ status: "hidden", value: null, rackPosition: i + 1 }),
    );
    const { getByTestId } = render(
      <PlayerRack wires={wires} isLocal={false} infoTokens={[]} />,
    );
    expect(getByTestId("player-rack").className).toContain("flex-wrap");
    expect(getByTestId("player-rack").querySelectorAll("button[data-wire-position]")).toHaveLength(count);
  });
});

describe("PlayerRack — separate stands (#554)", () => {
  const hand = (isLocal: boolean) => ["4", "4.1", "9", "1", "4"].map((value, i) =>
    makeWire({ value: isLocal ? value : null, rackPosition: i + 1, stand: i < 3 ? 1 : 2 }));

  it.each([true, false])("Given a hand on two stands (own: %s), When it renders, Then each stand is its own labelled row, in order", (isLocal) => {
    resetIds();
    const { getByRole, getAllByTestId } = render(<PlayerRack wires={hand(isLocal)} isLocal={isLocal} infoTokens={[]} />);
    const places = (name: string) =>
      [...getByRole("group", { name }).querySelectorAll("button")].map((wire) => wire.getAttribute("data-wire-position"));
    expect(places("Stand 1")).toEqual(["1", "2", "3"]);
    expect(places("Stand 2")).toEqual(["4", "5"]);
    for (const stand of getAllByTestId("rack-stand")) {
      expect(stand.className).toContain("flex-wrap");
      expect(stand.className.includes("bg-game-rack")).toBe(isLocal);
    }
  });

  it("Given a hand on one stand, including games saved before stands, When it renders, Then it is one row with no stand label", () => {
    resetIds();
    const wires = [1, 2, 3].map((n) => makeWire({ value: String(n), rackPosition: n }));
    const { queryByRole, queryByText } = render(<PlayerRack wires={wires} isLocal infoTokens={[]} />);
    expect(queryByRole("group")).toBeNull();
    expect(queryByText(/Stand/)).toBeNull();
  });
});

describe("wireName (#554)", () => {
  it("counts from the left of the wire's own stand, and names the stand only when there are two", () => {
    resetIds();
    const two = [1, 2, 3, 4, 5].map((n) => makeWire({ rackPosition: n, stand: n < 4 ? 1 : 2 }));
    const one = [1, 2].map((n) => makeWire({ playerId: "other", rackPosition: n }));
    const all = [...two, ...one];
    expect(wireName(two[2], all)).toBe("stand 1, wire #3");
    expect(wireName(two[4], all)).toBe("stand 2, wire #2");
    expect(wireLabel(two[3], all)).toBe("Stand 2, wire #1");
    expect(wireLabel(one[1], all)).toBe("Wire #2");
  });
});
