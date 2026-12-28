import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent, within } from "@testing-library/react";

import { GameClient } from "../app/game/[joinCode]/GameClient";
import { makeGame, makePlayer, resetIds } from "./fixtures";
import type { ServerMessage } from "@tabletop/shared";
import type { FlipTableView } from "@tabletop/shared";

const mockPush = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

vi.mock("../app/hooks/useMissionOutcomes", () => ({
  useMissionOutcomes: () => ({}),
}));

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static OPEN = 1;
  static CLOSED = 3;

  url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    setTimeout(() => {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.();
    }, 0);
  }

  simulateMessage(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

function getWs(): MockWebSocket {
  return MockWebSocket.instances[MockWebSocket.instances.length - 1];
}

function flipView(overrides: Partial<FlipTableView> = {}): FlipTableView {
  return {
    phase: "round-in-progress",
    roundNumber: 1,
    dealerId: "p1",
    turnPlayerId: "p1",
    players: [
      { id: "p1", name: "Alice", status: "active", hand: [], totalScore: 0, uniqueNumberCount: 0, rounds: [] },
      { id: "p2", name: "Bob", status: "active", hand: [], totalScore: 0, uniqueNumberCount: 0, rounds: [] },
    ],
    shoeRemaining: 90,
    discardCount: 0,
    pendingAction: null,
    flip3Stack: [],
    lastRoundResult: null,
    winnerId: null,
    resolutionLog: [],
    turnDeadline: null,
    ...overrides,
  };
}

function flipGameStateMessage(overrides: {
  gameOverrides?: Parameters<typeof makeGame>[0];
  flip?: Partial<FlipTableView>;
  localPlayerId?: string;
} = {}): ServerMessage {
  const players = [makePlayer({ id: "p1", name: "Alice" }), makePlayer({ id: "p2", name: "Bob" })];
  return {
    type: "game_state",
    game: makeGame({ id: "g1", gameType: "flip", status: "active", ...overrides.gameOverrides }),
    players,
    localPlayerId: overrides.localPlayerId ?? "p1",
    flip: flipView(overrides.flip),
    // Flip's broadcast omits these — undefined at runtime, matching #382.
  } as unknown as ServerMessage;
}

describe("GameClient — Flip rendering (#383)", () => {
  beforeEach(() => {
    resetIds();
    MockWebSocket.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", MockWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
  });

  const waitingFlip = (seats: number, ready = seats) => ({
    type: "game_state",
    game: makeGame({ gameType: "flip", status: "waiting", captainId: "p1", maxPlayers: 5 }),
    localPlayerId: "p1",
    players: Array.from({ length: seats }, (_, i) =>
      makePlayer({ id: `p${i + 1}`, seatOrder: i, ready: i < ready }),
    ),
    flip: null,
    lobbyConfig: null,
  });

  it("waits for three ready Flip players without requiring a full five-seat room", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();
    const start = () => screen.getByRole("button", { name: "Start Game" });
    for (const seats of [1, 2]) {
      act(() => ws.simulateMessage(waitingFlip(seats)));
      expect(start()).toBeDisabled();
      expect(screen.getByText("Flip needs at least 3 players.")).toBeInTheDocument();
    }
    act(() => ws.simulateMessage(waitingFlip(3, 2)));
    expect(start()).toBeDisabled();
    expect(screen.queryByText("Flip needs at least 3 players.")).not.toBeInTheDocument();
    act(() => ws.simulateMessage(waitingFlip(3)));
    expect(start()).toBeEnabled();
    fireEvent.click(start());
    expect(ws.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "start_game" }));
    expect(screen.getByRole("button", { name: "Starting..." })).toBeDisabled();
  });

  it("asks a ready guest to wait for a third player before the host can start", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p2" playerName="Bob" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();
    act(() => ws.simulateMessage({ ...waitingFlip(2), localPlayerId: "p2" }));
    expect(screen.getByText("Flip needs at least 3 players.")).toBeInTheDocument();
    expect(screen.queryByText(/Waiting for the host/)).not.toBeInTheDocument();
    act(() => ws.simulateMessage({ ...waitingFlip(3), localPlayerId: "p2" }));
    expect(screen.getByText(/Waiting for the host/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start Game" })).not.toBeInTheDocument();
  });

  it("lets a Flip host retry after a player leaves during Start", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();
    act(() => ws.simulateMessage(waitingFlip(3)));
    fireEvent.click(screen.getByRole("button", { name: "Start Game" }));
    act(() => {
      ws.simulateMessage({ type: "player_left", playerId: "p3", playerName: "Cara", gameEnded: false });
      ws.simulateMessage({ type: "error", message: "Need at least 3 players" });
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Need at least 3 players");
    expect(screen.getByRole("button", { name: "Start Game" })).toBeDisabled();
    act(() => ws.simulateMessage(waitingFlip(3)));
    fireEvent.click(screen.getByRole("button", { name: "Start Game" }));
    expect(ws.send.mock.calls.filter(([msg]) => JSON.parse(msg).type === "start_game")).toHaveLength(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps one Start pending when another player joins and readies before the reply", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();
    const initial = waitingFlip(3);
    act(() => ws.simulateMessage(initial));
    fireEvent.click(screen.getByRole("button", { name: "Start Game" }));

    act(() => ws.simulateMessage({ type: "player_left", playerId: "p3", playerName: "Cara", gameEnded: false }));
    expect(screen.getByText("Flip needs at least 3 players.")).toBeInTheDocument();
    const guest = makePlayer({ id: "p4", name: "Dan", seatOrder: 2, ready: false });
    act(() => ws.simulateMessage({ type: "player_joined", player: guest }));
    act(() => ws.simulateMessage({
      type: "players_updated",
      players: [...initial.players.slice(0, 2), { ...guest, ready: true }],
    }));

    const pending = screen.getByRole("button", { name: "Starting..." });
    expect(pending).toBeDisabled();
    fireEvent.click(pending);
    expect(ws.send.mock.calls.filter(([msg]) => JSON.parse(msg).type === "start_game")).toHaveLength(1);
  });

  it.each(["Need at least 3 players", "Not all players are ready"])(
    "allows a retry when the roster refills in the same batch as %s",
    (message) => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      const initial = waitingFlip(3);
      act(() => ws.simulateMessage(initial));
      const start = () => screen.getByRole("button", { name: "Start Game" });
      fireEvent.click(start());

      const guest = makePlayer({ id: "p4", name: "Dan", seatOrder: 2, ready: false });
      act(() => {
        ws.simulateMessage({ type: "player_left", playerId: "p3", playerName: "Cara", gameEnded: false });
        if (message === "Need at least 3 players") ws.simulateMessage({ type: "error", message });
        ws.simulateMessage({ type: "player_joined", player: guest });
        if (message === "Not all players are ready") ws.simulateMessage({ type: "error", message });
      });
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      expect(start()).toBeDisabled();
      act(() => ws.simulateMessage({
        type: "players_updated",
        players: [...initial.players.slice(0, 2), { ...guest, ready: true }],
      }));
      expect(start()).toBeEnabled();
      fireEvent.click(start());
      expect(ws.send.mock.calls.filter(([msg]) => JSON.parse(msg).type === "start_game")).toHaveLength(2);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Starting..." })).toBeDisabled();
    },
  );

  it("renders the Flip table, not the Wire Game board, for an active flip game", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();

    act(() => {
      ws.simulateMessage(flipGameStateMessage());
    });

    expect(screen.getByTestId("play-surface")).toBeInTheDocument();
    expect(screen.getByTestId("seat-rail")).toBeInTheDocument();
    // Wire-only affordance must never appear on this path.
    expect(screen.queryByText("Your turn — choose an action")).not.toBeInTheDocument();
    expect(screen.queryByText("Game Lobby")).not.toBeInTheDocument();
  });

  it("sends flip_hit when the local (active) player clicks Hit", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();

    act(() => {
      ws.simulateMessage(flipGameStateMessage());
    });

    fireEvent.click(screen.getByRole("button", { name: "Hit" }));
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "flip_hit" }));

    act(() => ws.simulateMessage(flipGameStateMessage({ flip: { decisionId: "next" } })));
    fireEvent.click(screen.getByRole("button", { name: "Hit" }));
    expect(ws.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "flip_hit", decisionId: "next" }));
  });

  it("shows a Start Round button to the dealer during awaiting-round-start, and sends flip_start_round on click", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();

    act(() => {
      ws.simulateMessage(
        flipGameStateMessage({ flip: { phase: "awaiting-round-start", turnPlayerId: null } }),
      );
    });

    const button = screen.getByRole("button", { name: "Start Round" });
    fireEvent.click(button);
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "flip_start_round" }));
  });

  it("does not show a Start Round button to a non-dealer during awaiting-round-start", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p2" playerName="Bob" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();

    act(() => {
      ws.simulateMessage(
        flipGameStateMessage({
          flip: { phase: "awaiting-round-start", turnPlayerId: null },
          localPlayerId: "p2",
        }),
      );
    });

    expect(screen.queryByRole("button", { name: "Start Round" })).not.toBeInTheDocument();
    expect(screen.getByText(/Waiting on the dealer/)).toBeInTheDocument();
  });

  it("shows the winner on game-over", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();

    act(() => {
      ws.simulateMessage(
        flipGameStateMessage({
          flip: {
            phase: "game-over",
            winnerId: "p1",
            players: [
              { id: "p1", name: "Alice", status: "active", hand: [], totalScore: 210, uniqueNumberCount: 0, rounds: [] },
              { id: "p2", name: "Bob", status: "active", hand: [], totalScore: 150, uniqueNumberCount: 0, rounds: [] },
            ],
          },
        }),
      );
    });

    expect(screen.getByText("Alice wins!")).toBeInTheDocument();
  });

  // Regression: FlipGameRoot built the picker's onChooseFreezeTarget/
  // onChooseFlip3Target props but never passed them through to FlipTable,
  // so a target-choice click (and, once it exists, C4's timeout self-target
  // through the same callbacks) had nothing to call.
  it("sends flip_choose_freeze_target with targetPlayerId when the flipper picks a target", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();

    act(() => {
      ws.simulateMessage(
        flipGameStateMessage({ flip: { pendingAction: { kind: "freeze", flipperId: "p1", eligibleTargetIds: ["p1", "p2"] } } }),
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Bob" }));
    expect(ws.send).toHaveBeenCalledWith(
      JSON.stringify({ type: "flip_choose_freeze_target", targetPlayerId: "p2" }),
    );
  });

  // #396 — FlipScoreboard.tsx existed and was tested since #365 but was
  // never mounted anywhere, so it never rendered real data. This is the
  // regression guard for that specific gap: round history present in
  // FlipTableView.players[].rounds must actually reach the screen.
  describe("scoreboard mount (#396)", () => {
    const roundHistory = [
      {
        roundNumber: 1,
        score: 43,
        busted: false,
        flip7: true,
        breakdown: { numbersSum: 28, plusSum: 0, hasX2: false, flip7Bonus: 15, total: 43, busted: false },
      },
    ];

    it("shows the scoreboard with the Flip 7 bonus as a distinct line during awaiting-round-start", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage(
          flipGameStateMessage({
            flip: {
              phase: "awaiting-round-start",
              turnPlayerId: null,
              roundNumber: 2,
              players: [
                { id: "p1", name: "Alice", status: "active", hand: [], totalScore: 43, uniqueNumberCount: 0, rounds: roundHistory },
                { id: "p2", name: "Bob", status: "active", hand: [], totalScore: 0, uniqueNumberCount: 0, rounds: [] },
              ],
            },
          }),
        );
      });

      expect(screen.getByRole("region", { name: "Scoreboard" })).toBeInTheDocument();
      expect(screen.getByText("28 + 15 bonus")).toBeInTheDocument();
    });

    it("hides the scoreboard before any round has completed", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage(
          flipGameStateMessage({ flip: { phase: "awaiting-round-start", turnPlayerId: null } }),
        );
      });

      expect(screen.queryByRole("region", { name: "Scoreboard" })).not.toBeInTheDocument();
    });

    it("shows the scoreboard alongside the winner on game-over", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage(
          flipGameStateMessage({
            flip: {
              phase: "game-over",
              winnerId: "p1",
              players: [
                { id: "p1", name: "Alice", status: "active", hand: [], totalScore: 210, uniqueNumberCount: 0, rounds: roundHistory },
                { id: "p2", name: "Bob", status: "active", hand: [], totalScore: 150, uniqueNumberCount: 0, rounds: [] },
              ],
            },
          }),
        );
      });

      expect(screen.getByText("Alice wins!")).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Scoreboard" })).toBeInTheDocument();
    });
  });

  // #410 (Caroline, off standby): the dev view didn't follow whoever owed
  // the next action — TurnControls only renders for the turn-holder, and a
  // flipper owed a Freeze/Flip 3 target choice mid-Flip-3 often isn't the
  // turn-holder, so that case showed zero controls anywhere.
  describe("dev view follows whoever owes the next action (#410)", () => {
    const seatOptions = [
      { name: "Alice", profileId: "p1" },
      { name: "Bob", profileId: "p2" },
    ];

    beforeEach(() => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
    });

    afterEach(() => {
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
    });

    it("follows the flipper owed a target choice even though a different player holds the turn", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" seatOptions={seatOptions} />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage(
          flipGameStateMessage({
            flip: {
              turnPlayerId: "p1",
              pendingAction: { kind: "freeze", flipperId: "p2", eligibleTargetIds: ["p1", "p2"] },
            },
          }),
        );
      });
      act(() => vi.advanceTimersByTime(0));

      const finalWs = getWs();
      expect(finalWs.url).toContain("profileId=p2");
      expect(finalWs.url).toContain("name=Bob");
    });

    it("follows the dealer at the awaiting-round-start boundary", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" seatOptions={seatOptions} />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage(
          flipGameStateMessage({
            flip: { phase: "awaiting-round-start", dealerId: "p2", turnPlayerId: null },
          }),
        );
      });
      act(() => vi.advanceTimersByTime(0));

      const finalWs = getWs();
      expect(finalWs.url).toContain("profileId=p2");
    });

    it("holds still on round-over/game-over instead of jumping to a phase with no controls to land on", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" seatOptions={seatOptions} />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage(
          flipGameStateMessage({
            flip: { phase: "game-over", winnerId: "p2", turnPlayerId: null },
          }),
        );
      });
      act(() => vi.advanceTimersByTime(0));

      expect(MockWebSocket.instances).toHaveLength(1);
    });

    it("initialFollowActingSeat=false opts a session out of the default entirely (#410's E2E-harness escape hatch)", () => {
      render(
        <GameClient devSeat
          joinCode="ABC123"
          profileId="p1"
          playerName="Alice"
          seatOptions={seatOptions}
          initialFollowActingSeat={false}
        />,
      );
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage(flipGameStateMessage({ flip: { turnPlayerId: "p2", pendingAction: null } }));
      });
      act(() => vi.advanceTimersByTime(0));

      // No auto-follow to Bob despite seatOptions being present (which
      // would otherwise default the toggle on) — still just the one
      // connection, as Alice.
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    it("stops auto-following once the toggle is switched off, without touching a manual switch", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" seatOptions={seatOptions} />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      // Land on the Flip active view first — the toggle only renders there.
      act(() => {
        ws.simulateMessage(flipGameStateMessage({ flip: { turnPlayerId: "p1", pendingAction: null } }));
      });
      act(() => vi.advanceTimersByTime(0));
      expect(MockWebSocket.instances).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));
      fireEvent.click(screen.getByLabelText("Follow acting seat"));

      act(() => {
        ws.simulateMessage(flipGameStateMessage({ flip: { turnPlayerId: "p2", pendingAction: null } }));
      });
      act(() => vi.advanceTimersByTime(0));

      expect(MockWebSocket.instances).toHaveLength(1);
    });

    it("'Go to acting seat' jumps once even while the toggle is off", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" seatOptions={seatOptions} />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage(flipGameStateMessage({ flip: { turnPlayerId: "p1", pendingAction: null } }));
      });
      act(() => vi.advanceTimersByTime(0));

      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));
      fireEvent.click(screen.getByLabelText("Follow acting seat"));

      act(() => {
        ws.simulateMessage(flipGameStateMessage({ flip: { turnPlayerId: "p2", pendingAction: null } }));
      });
      act(() => vi.advanceTimersByTime(0));
      expect(MockWebSocket.instances).toHaveLength(1);

      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Go to acting seat" }));
      });
      act(() => vi.advanceTimersByTime(0));

      const finalWs = getWs();
      expect(finalWs.url).toContain("profileId=p2");
    });
  });

  describe("active-game leave confirm (#434)", () => {
    function guestRoom() {
      const players = ["Alice", "Bob", "Cam", "Dee"].map((name, i) =>
        makePlayer({ id: "p" + (i + 1), name, seatOrder: i }),
      );
      const seat = flipView().players[0]!;
      return {
        ...flipGameStateMessage({
          gameOverrides: { captainId: "p1", maxPlayers: 5 },
          localPlayerId: "p2",
          flip: { players: players.map(({ id, name }) => ({ ...seat, id, name })) },
        }),
        players,
      };
    }

    it("renders a Leave affordance in the active game", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p2" playerName="Bob" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage(guestRoom());
      });

      expect(screen.getByRole("button", { name: "Leave" })).toBeInTheDocument();
    });

    it("clicking Leave opens the confirm rather than leaving immediately", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p2" playerName="Bob" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage(guestRoom());
      });

      fireEvent.click(screen.getByRole("button", { name: "Leave" }));

      expect(screen.getByRole("alertdialog")).toBeInTheDocument();
      expect(ws.send).not.toHaveBeenCalled();
    });

    it("updates an open confirmation when another player leaves the room", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p2" playerName="Bob" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => ws.simulateMessage(guestRoom()));
      fireEvent.click(screen.getByRole("button", { name: "Leave" }));
      const dialog = within(screen.getByRole("alertdialog"));
      expect(dialog.getByText(/play continues for everyone else/i)).toBeInTheDocument();

      // The room still has capacity for five and Flip retains the departed seat.
      act(() => ws.simulateMessage({ type: "player_left", playerId: "p4", playerName: "Dee", gameEnded: false }));
      expect(dialog.getByText(/close the room for everyone/i)).toBeInTheDocument();
      expect(dialog.queryByText(/play continues/i)).not.toBeInTheDocument();
      expect(ws.send).not.toHaveBeenCalled();
    });

    it("shows the heavier room-closes copy for the captain", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage(flipGameStateMessage({ gameOverrides: { captainId: "p1" }, localPlayerId: "p1" }));
      });

      fireEvent.click(screen.getByRole("button", { name: "Leave" }));
      expect(screen.getByText(/close the room for everyone/i)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Close the Room" })).toBeInTheDocument();
    });

    it("Cancel closes the confirm without sending leave_game or navigating", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p2" playerName="Bob" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage(guestRoom());
      });
      // mockPush isn't reset between tests in this file — assert the call
      // count is unchanged, not "never called".
      const pushCallsBefore = mockPush.mock.calls.length;

      fireEvent.click(screen.getByRole("button", { name: "Leave" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(ws.send).not.toHaveBeenCalled();
      expect(mockPush.mock.calls.length).toBe(pushCallsBefore);
    });

    it("confirming sends leave_game and routes to /play", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p2" playerName="Bob" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage(guestRoom());
      });

      // The trigger and the confirm's own button share the label "Leave" —
      // scope the second click to the dialog to disambiguate.
      fireEvent.click(screen.getByRole("button", { name: "Leave" }));
      fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Leave" }));

      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "leave_game" }));
      expect(mockPush).toHaveBeenCalledWith("/play");
    });

    // #434 — nobody else needs a notice the way Wire's non-host leave needs
    // MissionEndedNotice (#432): play continues, and the departed seat
    // showing "Left" in the live seat-rail broadcast IS the notification.
    it("a remaining player sees the departed seat marked Left in the live table, no separate interstitial", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage(
          flipGameStateMessage({
            gameOverrides: { captainId: "p1" },
            localPlayerId: "p1",
            flip: {
              players: [
                { id: "p1", name: "Alice", status: "active", hand: [], totalScore: 0, uniqueNumberCount: 0, rounds: [] },
                { id: "p2", name: "Bob", status: "left", hand: [], totalScore: 0, uniqueNumberCount: 0, rounds: [] },
              ],
            },
          }),
        );
      });

      expect(screen.getByText("Left")).toBeInTheDocument();
      expect(screen.queryByText("Mission Ended")).not.toBeInTheDocument();
      expect(screen.queryByText("Room Closed")).not.toBeInTheDocument();
    });
  });
});
