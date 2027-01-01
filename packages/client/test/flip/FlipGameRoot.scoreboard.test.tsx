import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { FlipPlayerView, FlipTableView } from "@tabletop/shared";
import { FlipGameRoot } from "../../app/components/flip/FlipGameRoot";

const player = (over: Partial<FlipPlayerView>): FlipPlayerView => ({
  id: "p1",
  name: "Alice",
  status: "active",
  hand: [],
  totalScore: 0,
  uniqueNumberCount: 0,
  rounds: [],
  ...over,
});

const round = (roundNumber: number, score: number, busted = false) => ({
  roundNumber,
  score,
  busted,
  flip7: false,
  breakdown: null,
});

const alice = player({ totalScore: 42, rounds: [round(1, 30), round(2, 12)] });
const bob = player({ id: "p2", name: "Bob", totalScore: 9, rounds: [round(1, 0, true), round(2, 9)] });
const cara = player({ id: "p3", name: "Cara", totalScore: 9, rounds: [round(1, 4), round(2, 5)] });

function renderRoot(phase: FlipTableView["phase"], players: FlipPlayerView[], reconnectingIds: string[] = []) {
  const view: FlipTableView = {
    phase,
    roundNumber: 2,
    dealerId: "p1",
    turnPlayerId: null,
    players,
    shoeRemaining: 50,
    discardCount: 0,
    pendingAction: null,
    flip3Stack: [],
    lastRoundResult: null,
    resolutionLog: [],
    winnerId: phase === "game-over" ? "p1" : null,
    turnDeadline: null,
  };
  const { unmount } = render(
    <FlipGameRoot
      flip={view}
      localPlayerId="p1"
      onHit={vi.fn()}
      onFreeze={vi.fn()}
      onChooseFreezeTarget={vi.fn()}
      onChooseFlip3Target={vi.fn()}
      onStartRound={vi.fn()}
      reconnectingIds={reconnectingIds}
    />,
  );
  const rows = within(screen.getByRole("region", { name: "Scoreboard" }))
    .getAllByRole("row")
    .map((row) => [...row.children].map((cell) => cell.textContent));
  unmount();
  return rows;
}

describe.each(["awaiting-round-start", "game-over"] as const)(
  "FlipGameRoot scoreboard when a player leaves, %s (#471)",
  (phase) => {
    const before = () => renderRoot(phase, [alice, bob, cara]);

    it("Given two finished rounds, When a player leaves between rounds, Then their row is marked Left and every score stays", () => {
      const after = renderRoot(phase, [alice, bob, { ...cara, status: "left" }]);

      expect(before()[3]).toEqual(["Cara", "4", "5", "9"]);
      expect(after).toEqual([...before().slice(0, 3), ["Cara Left", "4", "5", "9"]]);
    });

    it("Given a second round under way, When a player leaves mid-round, Then that round is blank for them and round 1 still counts", () => {
      const left = player({ ...cara, status: "left", totalScore: 4, rounds: [round(1, 4)] });

      expect(renderRoot(phase, [alice, bob, left])[3]).toEqual(["Cara Left", "4", "–", "4"]);
    });

    it("Given a player whose connection dropped, When they come back in time, Then their row is not marked Left", () => {
      const whileAway = renderRoot(phase, [alice, bob, cara], ["p3"]);
      const back = renderRoot(phase, [alice, bob, cara]);

      expect(whileAway).toEqual(before());
      expect(back).toEqual(before());
      expect(back.flat().join()).not.toContain("Left");
    });
  },
);
