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
// Busted every round: a real 0, which must stay on the board.
const bob = player({
  id: "p2",
  name: "Bob",
  status: "busted",
  rounds: [round(1, 0, true), round(2, 0, true)],
});
const caraBefore = player({ id: "p3", name: "Cara", totalScore: 9, rounds: [round(1, 4), round(2, 5)] });
const caraDeparted = player({ id: "p3", name: "Cara", status: "left" });

function renderRoot(phase: FlipTableView["phase"], players: FlipPlayerView[]) {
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
    />,
  );
  const rows = within(screen.getByRole("region", { name: "Scoreboard" }))
    .getAllByRole("row")
    .map((row) => row.textContent);
  unmount();
  return rows;
}

describe.each(["awaiting-round-start", "game-over"] as const)(
  "FlipGameRoot scoreboard after a player leaves, %s (#471)",
  (phase) => {
    it("Given three players with scores, When one leaves, Then only their row goes and the others read the same", () => {
      const before = renderRoot(phase, [alice, bob, caraBefore]);
      const after = renderRoot(phase, [alice, bob, caraDeparted]);

      expect(before).toHaveLength(4);
      expect(after).toEqual(before.slice(0, 3));
      expect(after.join()).not.toContain("Cara");
    });

    it("Given a player who busted every round, When the scoreboard shows, Then their 0 stays on it", () => {
      const rows = renderRoot(phase, [alice, bob, caraDeparted]);

      expect(rows).toContainEqual(expect.stringMatching(/^Bob.*0$/));
    });
  },
);
