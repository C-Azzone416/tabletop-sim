import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { ValidationTracker } from "../app/components/ValidationTracker";
import { makeValidationToken, resetIds } from "./fixtures";

describe("ValidationTracker (#153)", () => {
  it("renders every value with a green outline (pending) when nothing is validated", () => {
    resetIds();
    render(<ValidationTracker validationTokens={[]} missionNumber={1} />);
    const tile = screen.getByText("3");
    expect(tile.className).toContain("border-p4");
    expect(tile.className).not.toContain("bg-p4 ");
    expect(tile.className).not.toContain("bg-blue");
  });

  it("fills a validated value solid green", () => {
    resetIds();
    render(
      <ValidationTracker
        validationTokens={[makeValidationToken({ wireColor: "blue", wireValue: "3" })]}
        missionNumber={1}
      />,
    );
    const validatedTile = screen.getByText("3");
    expect(validatedTile.className).toContain("bg-p4 ");

    const pendingTile = screen.getByText("4");
    expect(pendingTile.className).not.toContain("bg-p4 ");
    expect(pendingTile.className).toContain("border-p4");
  });

  it("never uses blue styling, even for blue wires", () => {
    resetIds();
    render(
      <ValidationTracker
        validationTokens={[makeValidationToken({ wireColor: "blue", wireValue: "1" })]}
        missionNumber={1}
      />,
    );
    for (const value of ["1", "2", "3", "4", "5", "6"]) {
      expect(screen.getByText(value).className).not.toMatch(/\bblue\b/);
    }
  });
});

describe("ValidationTracker yellow and red wires (#254)", () => {
  const slots = () => screen.getAllByTitle(/^(blue|yellow|red) /).map((tile) => tile.title);
  const blueSlots = Array.from({ length: 12 }, (_, i) => `blue ${i + 1}`);

  it("Given a mission with yellow and red wires, When none is validated, Then only the blue slots show", () => {
    resetIds();
    render(<ValidationTracker validationTokens={[]} missionNumber={6} />);
    expect(slots()).toEqual(blueSlots);
  });

  it("Given a yellow wire is cut, When its validation arrives, Then a filled slot shows its value after the blue ones", () => {
    resetIds();
    render(
      <ValidationTracker
        validationTokens={[makeValidationToken({ wireColor: "yellow", wireValue: "3.1" })]}
        missionNumber={6}
      />,
    );
    expect(slots()).toEqual([...blueSlots, "yellow 3.1"]);
    expect(screen.getByText("3.1").className).toContain("bg-p4 ");
    expect(screen.getByText("3").className).not.toContain("bg-p4 ");
  });

  it("Given several validated colour wires, When they arrive out of order, Then their slots are in number order", () => {
    resetIds();
    render(
      <ValidationTracker
        validationTokens={[
          makeValidationToken({ wireColor: "yellow", wireValue: "10.1" }),
          makeValidationToken({ wireColor: "red", wireValue: "9.5" }),
          makeValidationToken({ wireColor: "yellow", wireValue: "2.1" }),
        ]}
        missionNumber={6}
      />,
    );
    expect(slots().slice(12)).toEqual(["yellow 2.1", "red 9.5", "yellow 10.1"]);
  });
});
