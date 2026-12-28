import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import { GameClient } from "../app/game/[joinCode]/GameClient";
import {
  makeGame,
  makePlayer,
  makeWire,
  makeInfoToken,
  resetIds,
} from "./fixtures";
import type { ServerMessage } from "@tabletop/shared";

const mockPush = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

let mockMissionOutcomes: Record<number, "won" | "lost"> = {};
vi.mock("../app/hooks/useMissionOutcomes", () => ({
  useMissionOutcomes: () => mockMissionOutcomes,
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

  simulateMessage(data: ServerMessage) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

function getWs(): MockWebSocket {
  return MockWebSocket.instances[MockWebSocket.instances.length - 1];
}

describe("GameClient — full game flow integration", () => {
  beforeEach(() => {
    resetIds();
    MockWebSocket.instances = [];
    mockMissionOutcomes = {};
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", MockWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
  });

  it("shows lobby state when no game exists yet", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
    act(() => vi.advanceTimersByTime(0));
    expect(screen.getByText("Game Lobby")).toBeInTheDocument();
    expect(screen.getByText("ABC123")).toBeInTheDocument();
  });

  it("transitions through lobby → setup → active → game over", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();

    // 1. Game created → lobby
    act(() => {
      ws.simulateMessage({
        type: "game_created", lobbyConfig: null,
        game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
        player: makePlayer({ id: "p1", name: "Alice" }),
      });
    });

    expect(screen.getByText("Game Lobby")).toBeInTheDocument();
    expect(screen.getByText("Alice")).toBeInTheDocument();

    // 2. Another player joins
    act(() => {
      ws.simulateMessage({
        type: "player_joined",
        player: makePlayer({ id: "p2", name: "Bob" }),
      });
    });
    expect(screen.getByText("Bob")).toBeInTheDocument();

    // 3. Game starts → setup phase
    const setupGame = makeGame({ id: "g1", status: "setup", captainId: "p1" });
    const players = [
      makePlayer({ id: "p1", name: "Alice" }),
      makePlayer({ id: "p2", name: "Bob" }),
    ];
    const wires = [
      makeWire({ id: "w1", playerId: "p1", rackPosition: 1 }),
      makeWire({ id: "w2", playerId: "p2", rackPosition: 1, value: "3" }),
    ];

    act(() => {
      ws.simulateMessage({
        type: "game_started",
        candidates: [],
        game: setupGame,
        players,
        wires,
      });
    });

    expect(screen.getByText("Place Your Opening Info Token")).toBeInTheDocument();

    // 4. Last player's placement lands → server re-broadcasts game_state with
    // status flipped to active (place_info_token's real transition path —
    // there's no separate "setup complete" message since #131).
    const activeGame = makeGame({
      id: "g1",
      status: "active",
      captainId: "p1",
      currentTurnPlayerId: "p1",
      detonatorPosition: 0,
      detonatorMax: 4,
    });

    act(() => {
      ws.simulateMessage({
        type: "game_state", lobbyConfig: null,
        candidates: [],
        game: activeGame,
        players,
        wires,
        infoTokens: [],
        validationTokens: [],
        localPlayerId: "p1",
      });
    });

    expect(screen.getByText("Your turn — choose an action")).toBeInTheDocument();

    // 5. Game over → overlay
    act(() => {
      ws.simulateMessage({
        type: "game_over",
        result: "won",
        reason: "All values validated!",
      });
    });

    expect(screen.getByText("Mission Complete!")).toBeInTheDocument();
    expect(screen.getByText("All values validated!")).toBeInTheDocument();
  });

  it("shows error banner when server sends error", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();

    act(() => {
      ws.simulateMessage({
        type: "game_created", lobbyConfig: null,
        game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
        player: makePlayer({ id: "p1", name: "Alice" }),
      });
    });

    act(() => {
      ws.simulateMessage({ type: "error", message: "Game is full" });
    });

    expect(screen.getByText("Game is full")).toBeInTheDocument();
  });

  describe("mission unlock gating (#179)", () => {
    function renderCaptainInLobby() {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });
      return ws;
    }

    it("locks missions past highest_beaten+1 for a fresh profile", () => {
      renderCaptainInLobby();
      expect(screen.getByRole("button", { name: /Mission 1/ })).toBeInTheDocument();
      expect(screen.getByTestId("mission-locked-2")).toBeInTheDocument();
    });

    it("unlocks the next mission once the profile's outcomes show the previous one won", () => {
      mockMissionOutcomes = { 1: "won", 2: "won" };
      renderCaptainInLobby();
      expect(screen.getByRole("button", { name: /Mission 3/ })).toBeInTheDocument();
      expect(screen.getByTestId("mission-locked-4")).toBeInTheDocument();
    });

    it("unlocks every mission when dev tools are on, ignoring outcomes (dev bypass)", () => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
      mockMissionOutcomes = {};
      renderCaptainInLobby();
      expect(screen.getByRole("button", { name: /Mission 8/ })).toBeInTheDocument();
      expect(screen.queryByTestId(/mission-locked-/)).not.toBeInTheDocument();
    });
  });

  describe("dev panel: Skip Turn", () => {
    function renderActiveGame() {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_started",
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({
            id: "g1",
            status: "active",
            captainId: "p1",
            currentTurnPlayerId: "p1",
            detonatorPosition: 0,
            detonatorMax: 4,
          }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });
    }

    it("does not render the dev panel toggle when NEXT_PUBLIC_ENABLE_DEV_TOOLS is unset", () => {
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
      renderActiveGame();
      expect(screen.queryByRole("button", { name: "Open dev tools" })).not.toBeInTheDocument();
    });

    it("renders Skip Turn inside the dev panel when NEXT_PUBLIC_ENABLE_DEV_TOOLS=true", () => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
      renderActiveGame();
      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));
      expect(screen.getByText("Skip Turn")).toBeInTheDocument();
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
    });

    it("calls POST /dev/advance-turn with joinCode on click", () => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
      process.env.NEXT_PUBLIC_SERVER_URL = "http://localhost:3001";
      const fetchMock = vi.fn().mockResolvedValue({ ok: true });
      vi.stubGlobal("fetch", fetchMock);

      renderActiveGame();
      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));

      const btn = screen.getByText("Skip Turn");
      fireEvent.click(btn);

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:3001/dev/advance-turn",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ joinCode: "ABC123" }),
        })
      );

      vi.unstubAllGlobals();
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
    });
  });

  describe("dev panel: Reveal All Tokens", () => {
    function renderSetupGame() {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_started",
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
        });
      });
    }

    function renderActiveGame() {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_started",
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({
            id: "g1",
            status: "active",
            captainId: "p1",
            currentTurnPlayerId: "p1",
            detonatorPosition: 0,
            detonatorMax: 4,
          }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });
    }

    it("does not render the dev panel toggle when NEXT_PUBLIC_ENABLE_DEV_TOOLS is unset", () => {
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
      renderSetupGame();
      expect(screen.queryByRole("button", { name: "Open dev tools" })).not.toBeInTheDocument();
    });

    it("renders during setup phase when NEXT_PUBLIC_ENABLE_DEV_TOOLS=true", () => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
      renderSetupGame();
      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));
      expect(screen.getByText("Reveal All Tokens")).toBeInTheDocument();
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
    });

    it("renders during active play alongside Skip Turn", () => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
      renderActiveGame();
      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));
      expect(screen.getByText("Reveal All Tokens")).toBeInTheDocument();
      expect(screen.getByText("Skip Turn")).toBeInTheDocument();
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
    });

    it("calls POST /dev/reveal-all-tokens with joinCode on click", () => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
      process.env.NEXT_PUBLIC_SERVER_URL = "http://localhost:3001";
      const fetchMock = vi.fn().mockResolvedValue({ ok: true });
      vi.stubGlobal("fetch", fetchMock);

      renderSetupGame();
      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));

      const btn = screen.getByText("Reveal All Tokens");
      fireEvent.click(btn);

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:3001/dev/reveal-all-tokens",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ joinCode: "ABC123" }),
        })
      );

      vi.unstubAllGlobals();
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
    });

    // #172: toggle state is derived from state.infoTokens (bobcat's #184
    // server piece stamps every reveal-all-created token devCreated: true
    // and broadcasts it in game_state) — not tracked as local component
    // state. That means it updates correctly for every connected client,
    // not just whoever clicked the button, and survives a reconnect.
    it("shows Hide Dev Tokens once a devCreated info token appears via game_state", () => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
      renderSetupGame();
      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));
      expect(screen.getByText("Reveal All Tokens")).toBeInTheDocument();

      const ws = getWs();
      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
          infoTokens: [makeInfoToken({ wireId: "w1", devCreated: true })],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });

      expect(screen.getByText("Hide Dev Tokens")).toBeInTheDocument();
      expect(screen.queryByText("Reveal All Tokens")).not.toBeInTheDocument();

      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
    });

    it("flips back to Reveal All Tokens once no devCreated tokens remain in state", () => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
      renderSetupGame();
      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));

      const ws = getWs();
      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
          infoTokens: [makeInfoToken({ wireId: "w1", devCreated: true })],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });
      expect(screen.getByText("Hide Dev Tokens")).toBeInTheDocument();

      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });

      expect(screen.getByText("Reveal All Tokens")).toBeInTheDocument();
      expect(screen.queryByText("Hide Dev Tokens")).not.toBeInTheDocument();

      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
    });

    it("calls POST /dev/hide-dev-tokens with joinCode when Hide Dev Tokens is clicked", () => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
      process.env.NEXT_PUBLIC_SERVER_URL = "http://localhost:3001";
      const fetchMock = vi.fn().mockResolvedValue({ ok: true });
      vi.stubGlobal("fetch", fetchMock);

      renderSetupGame();
      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));

      const ws = getWs();
      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
          infoTokens: [makeInfoToken({ wireId: "w1", devCreated: true })],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });

      fireEvent.click(screen.getByText("Hide Dev Tokens"));

      expect(fetchMock).toHaveBeenCalledWith(
        "http://localhost:3001/dev/hide-dev-tokens",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ joinCode: "ABC123" }),
        })
      );

      vi.unstubAllGlobals();
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
    });
  });

  it("shows loss overlay on game_over lost", () => {
    render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
    act(() => vi.advanceTimersByTime(0));
    const ws = getWs();

    const game = makeGame({
      id: "g1",
      status: "active",
      captainId: "p1",
      currentTurnPlayerId: "p1",
      detonatorPosition: 3,
      detonatorMax: 4,
    });

    act(() => {
      ws.simulateMessage({
        type: "game_created", lobbyConfig: null,
        game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
        player: makePlayer({ id: "p1", name: "Alice" }),
      });
    });

    act(() => {
      ws.simulateMessage({
        type: "game_started",
        candidates: [],
        game: { ...game, status: "setup" },
        players: [makePlayer({ id: "p1", name: "Alice" })],
        wires: [makeWire({ id: "w1", playerId: "p1" })],
      });
    });

    act(() => {
      ws.simulateMessage({
        type: "game_state", lobbyConfig: null,
        candidates: [],
        game,
        players: [makePlayer({ id: "p1", name: "Alice" })],
        wires: [makeWire({ id: "w1", playerId: "p1" })],
        infoTokens: [],
        validationTokens: [],
        localPlayerId: "p1",
      });
    });

    act(() => {
      ws.simulateMessage({
        type: "game_over",
        result: "lost",
        reason: "Detonator exploded!",
      });
    });

    expect(screen.getByText("Mission Failed")).toBeInTheDocument();
    expect(screen.getByText("Detonator exploded!")).toBeInTheDocument();
  });

  describe("continue playing after win/loss (#157)", () => {
    it("captain sees mission controls and sending next_mission over WS", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      const game = makeGame({ id: "g1", status: "active", captainId: "p1", mission: 2 });

      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game,
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });
      act(() => {
        ws.simulateMessage({ type: "game_over", result: "won", reason: "All wires cut!" });
      });

      const nextMissionButton = screen.getByRole("button", { name: "Next Mission (3)" });
      fireEvent.click(nextMissionButton);

      const sentMessages = ws.send.mock.calls.map(([raw]) => JSON.parse(raw));
      expect(sentMessages).toContainEqual({ type: "next_mission", mission: 3 });
    });

    it("non-captain sees a waiting message, not mission controls", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p2" playerName="Bob" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      const game = makeGame({ id: "g1", status: "active", captainId: "p1", mission: 1 });

      act(() => {
        ws.simulateMessage({
          type: "joined_game", lobbyConfig: null,
          game: { ...game, status: "waiting" },
          player: makePlayer({ id: "p2", name: "Bob" }),
          players: [makePlayer({ id: "p1", name: "Alice" }), makePlayer({ id: "p2", name: "Bob" })],
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game,
          players: [makePlayer({ id: "p1", name: "Alice" }), makePlayer({ id: "p2", name: "Bob" })],
          wires: [makeWire({ id: "w1", playerId: "p1" }), makeWire({ id: "w2", playerId: "p2" })],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p2",
        });
      });
      act(() => {
        ws.simulateMessage({ type: "game_over", result: "won", reason: "All wires cut!" });
      });

      expect(
        screen.getByText("Waiting for the captain to choose the next mission..."),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Next Mission/ })).not.toBeInTheDocument();
    });
  });

  describe("join code visibility (#138)", () => {
    it("does not duplicate the join code badge in the lobby (Lobby already shows it inline)", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });
      // Lobby renders the join code itself — exactly one occurrence expected.
      expect(screen.getAllByText("ABC123")).toHaveLength(1);
    });

    it("shows the join code badge during setup phase", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_started",
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
        });
      });
      expect(screen.getByText("ABC123")).toBeInTheDocument();
    });

    it("shows the join code badge during active play", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_started",
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({
            id: "g1",
            status: "active",
            captainId: "p1",
            currentTurnPlayerId: "p1",
            detonatorPosition: 0,
            detonatorMax: 4,
          }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });
      expect(screen.getByText("ABC123")).toBeInTheDocument();
    });
  });

  describe("prominent error display (#error-visibility)", () => {
    it("shows an alert-role error toast during setup phase (previously had no error surface at all)", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_started",
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
        });
      });
      act(() => {
        ws.simulateMessage({ type: "error", message: "Not your turn" });
      });
      expect(screen.getByRole("alert")).toHaveTextContent("Not your turn");
    });

    it("shows an alert-role error toast during active play", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();
      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_started",
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
        });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({
            id: "g1",
            status: "active",
            captainId: "p1",
            currentTurnPlayerId: "p1",
            detonatorPosition: 0,
            detonatorMax: 4,
          }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1" })],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });
      act(() => {
        ws.simulateMessage({ type: "error", message: "Invalid action" });
      });
      expect(screen.getByRole("alert")).toHaveTextContent("Invalid action");
    });
  });

  describe("dev panel seat switching (#144)", () => {
    const seatOptions = [
      { name: "Dev", profileId: "p1" },
      { name: "Alice", profileId: "p2" },
    ];

    beforeEach(() => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
    });

    afterEach(() => {
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
    });

    it("does not render the dev panel toggle when seatOptions is empty and dev tools are off", () => {
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Dev" seatOptions={[]} />);
      act(() => vi.advanceTimersByTime(0));
      expect(screen.queryByRole("button", { name: "Open dev tools" })).not.toBeInTheDocument();
    });

    it("renders a button per seat once the collapsed panel is opened", () => {
      render(
        <GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Dev" seatOptions={seatOptions} />
      );
      act(() => vi.advanceTimersByTime(0));
      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));
      expect(screen.getByRole("button", { name: "Dev" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Alice" })).toBeInTheDocument();
    });

    it("switching seats closes the old WS connection and opens a new one with the new identity", () => {
      render(
        <GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Dev" seatOptions={seatOptions} />
      );
      act(() => vi.advanceTimersByTime(0));
      const firstWs = getWs();
      expect(firstWs.url).toContain("profileId=p1");
      expect(firstWs.url).toContain("name=Dev");
      expect(MockWebSocket.instances).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Alice" }));
      });
      act(() => vi.advanceTimersByTime(0));

      expect(firstWs.close).toHaveBeenCalled();
      // #462 — a seat switch must close with DEV_SEAT_SWITCH_CLOSE_CODE
      // (4700), not a bare close: that's what tells the server's #446
      // grace-window logic this seat is parked, not leaving. A plain close
      // here would silently drop a seat left switched-away-from for more
      // than DISCONNECT_GRACE_MS during a longer manual multi-seat session.
      expect(firstWs.close).toHaveBeenCalledWith(4700, "dev seat switch");
      expect(MockWebSocket.instances).toHaveLength(2);
      const secondWs = getWs();
      expect(secondWs.url).toContain("profileId=p2");
      expect(secondWs.url).toContain("name=Alice");
    });

    it("clicking the already-active seat does not reconnect", () => {
      render(
        <GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Dev" seatOptions={seatOptions} />
      );
      act(() => vi.advanceTimersByTime(0));
      expect(MockWebSocket.instances).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Dev" }));
      });
      act(() => vi.advanceTimersByTime(0));

      expect(MockWebSocket.instances).toHaveLength(1);
    });
  });

  describe("auto-switch to turn holder on setup→active transition (#149)", () => {
    const seatOptions = [
      { name: "Dev", profileId: "p1" },
      { name: "Carol", profileId: "p4" },
    ];

    beforeEach(() => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
    });

    afterEach(() => {
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
    });

    it("follows the turn holder when the last opening-token placement lands on a different seat", () => {
      render(
        <GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Dev" seatOptions={seatOptions} />
      );
      act(() => vi.advanceTimersByTime(0));
      const devWs = getWs();

      act(() => {
        devWs.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Dev" }),
        });
      });
      act(() => {
        devWs.simulateMessage({
          type: "game_started",
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1", currentTurnPlayerId: "p4" }),
          players: [makePlayer({ id: "p1", name: "Dev" }), makePlayer({ id: "p4", name: "Carol" })],
          wires: [makeWire({ id: "w1", playerId: "p4" })],
        });
      });

      // Tester switches to Carol to place the last opening token as her.
      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Carol" }));
      });
      act(() => vi.advanceTimersByTime(0));
      expect(MockWebSocket.instances).toHaveLength(2);

      // Carol's placement was last — game goes active on the CAPTAIN's turn
      // (Dev), not Carol's. Broadcast arrives on Carol's still-open socket.
      const carolWs = getWs();
      act(() => {
        carolWs.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({
            id: "g1",
            status: "active",
            captainId: "p1",
            currentTurnPlayerId: "p1",
            detonatorPosition: 0,
            detonatorMax: 3,
          }),
          players: [makePlayer({ id: "p1", name: "Dev" }), makePlayer({ id: "p4", name: "Carol" })],
          wires: [makeWire({ id: "w1", playerId: "p4" })],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p4",
        });
      });
      act(() => vi.advanceTimersByTime(0));

      // Auto-followed the turn holder: a third WS connection opens as Dev.
      expect(MockWebSocket.instances).toHaveLength(3);
      const finalWs = getWs();
      expect(finalWs.url).toContain("profileId=p1");
      expect(finalWs.url).toContain("name=Dev");
    });

    it("shows which seat is currently being viewed on the collapsed toggle", () => {
      render(
        <GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Dev" seatOptions={seatOptions} />
      );
      act(() => vi.advanceTimersByTime(0));
      const toggle = screen.getByRole("button", { name: "Open dev tools" });
      expect(toggle.textContent).toContain("Viewing: Dev");

      fireEvent.click(toggle);
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Carol" }));
      });
      act(() => vi.advanceTimersByTime(0));
      fireEvent.click(screen.getByRole("button", { name: "Close dev tools" }));

      const toggleAfter = screen.getByRole("button", { name: "Open dev tools" });
      expect(toggleAfter.textContent).toContain("Viewing: Carol");
    });

    // #432 review — without DevPanel's explicit `key`, this raced React's
    // no-key positional reconciliation: the active-Wire-game branch's new
    // leave affordance shifted DevPanel to a different sibling index than
    // the setup branch used, so this exact transition unmounted the open
    // panel and mounted a fresh, collapsed one — caught as a red
    // dev-reveal-tokens.spec.ts run in CI, not by any test in this file
    // (nothing here previously drove an open DevPanel across a real
    // setup->active transition). Reverting the `key` fix reproduces this
    // failing locally.
    it("keeps the dev panel open across a setup -> active transition (#432 review)", () => {
      render(
        <GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Dev" seatOptions={seatOptions} />
      );
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage({
          type: "game_started",
          candidates: [],
          game: makeGame({ id: "g1", status: "setup", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Dev" }), makePlayer({ id: "p2", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1", rackPosition: 1 })],
        });
      });

      fireEvent.click(screen.getByRole("button", { name: "Open dev tools" }));
      expect(screen.getByRole("button", { name: "Close dev tools" })).toBeInTheDocument();

      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({ id: "g1", status: "active", captainId: "p1", currentTurnPlayerId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Dev" }), makePlayer({ id: "p2", name: "Alice" })],
          wires: [makeWire({ id: "w1", playerId: "p1", rackPosition: 1 })],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });

      // Still open — not reset to the collapsed default.
      expect(screen.getByRole("button", { name: "Close dev tools" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Open dev tools" })).not.toBeInTheDocument();
    });
  });

  // #451 — the lobby's Leave affordance, room_closed (host departure, every
  // phase), and player_left (roster updates, no ghost entries).
  describe("leave / room_closed / player_left (#451, #430)", () => {
    it("sends leave_game and routes to /play when Leave is clicked in the lobby", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });

      fireEvent.click(screen.getByRole("button", { name: /leave/i }));

      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "leave_game" }));
      expect(mockPush).toHaveBeenCalledWith("/play");
    });

    it("removes a departed player from the lobby roster, no ghost entry", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });
      act(() => {
        ws.simulateMessage({ type: "player_joined", player: makePlayer({ id: "p2", name: "Bob" }) });
      });
      expect(screen.getByText("Bob")).toBeInTheDocument();

      act(() => {
        ws.simulateMessage({ type: "player_left", playerId: "p2", playerName: "Bob" });
      });

      expect(screen.queryByText("Bob")).not.toBeInTheDocument();
      expect(screen.getByText("Alice")).toBeInTheDocument();
    });

    it("shows a notice and an explicit way to /play when the host closes the room from the lobby", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p2" playerName="Bob" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage({
          type: "joined_game", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p2", name: "Bob" }),
          players: [makePlayer({ id: "p1", name: "Alice" }), makePlayer({ id: "p2", name: "Bob" })],
        });
      });
      expect(screen.getByText("Game Lobby")).toBeInTheDocument();

      act(() => {
        ws.simulateMessage({
          type: "room_closed",
          reason: "The host left. The room has been closed.",
        });
      });

      expect(screen.getByText("Room Closed")).toBeInTheDocument();
      expect(screen.getByText("The host left. The room has been closed.")).toBeInTheDocument();
      expect(screen.queryByText("Game Lobby")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Back to Play" }));
      expect(mockPush).toHaveBeenCalledWith("/play");
    });

    // Not per-game (#432/#434 own the per-game consequences of a non-host
    // leaving) — room_closed pre-empts every phase branch, including active
    // play, which this test exercises to prove the "every phase" claim.
    it("shows the same notice when the host closes the room mid-game", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p2" playerName="Bob" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      const activeGame = makeGame({
        id: "g1",
        status: "active",
        captainId: "p1",
        currentTurnPlayerId: "p2",
      });
      const players = [
        makePlayer({ id: "p1", name: "Alice" }),
        makePlayer({ id: "p2", name: "Bob" }),
      ];

      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: activeGame,
          players,
          wires: [],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p2",
        });
      });
      expect(screen.getByText("Your turn — choose an action")).toBeInTheDocument();

      act(() => {
        ws.simulateMessage({
          type: "room_closed",
          reason: "The host left. The room has been closed.",
        });
      });

      expect(screen.getByText("Room Closed")).toBeInTheDocument();
      expect(screen.queryByText("Your turn — choose an action")).not.toBeInTheDocument();
    });
  });

  // #438 — the host resizing the room's player count from the lobby. The
  // engine gates (host-only, lobby-only, bounds, occupancy) are covered in
  // game-engine.test.ts; this only checks GameClient wires Lobby's picker to
  // the right outbound message.
  describe("player count control (#438)", () => {
    it("sends update_player_count with the picked value when the picker is used", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1", maxPlayers: 4 }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });

      fireEvent.click(screen.getByRole("button", { name: "3" }));

      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "update_player_count", maxPlayers: 3 }));
    });
  });

  // #329 — replicating the lobby config value. Lobby.tsx's own tests cover
  // the panel logic in depth; this only checks GameClient wires the
  // captain's edits out and a non-captain's broadcast in.
  describe("lobby config replication (#329)", () => {
    it("sends update_lobby_config when the captain picks a mission", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage({
          type: "game_created", lobbyConfig: null,
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p1", name: "Alice" }),
        });
      });

      // The mount-time default broadcast (mission 1) fires first; clear it
      // so this assertion is unambiguously about the click, not the mount.
      // Mission 1 is the only mission unlocked for a fresh profile in this
      // test file's mission-unlock mocking (see #179's own describe block
      // here) — clicking it re-fires onChange with the same value, which
      // still proves the click -> send wiring, not the value itself.
      ws.send.mockClear();
      fireEvent.click(screen.getByRole("button", { name: /Mission 1/ }));

      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "update_lobby_config", config: { mission: 1 } }));
    });

    it("shows a non-captain the captain's replicated pick, read-only, on lobby_config_updated", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p2" playerName="Bob" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage({
          type: "joined_game",
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          player: makePlayer({ id: "p2", name: "Bob" }),
          players: [makePlayer({ id: "p1", name: "Alice" }), makePlayer({ id: "p2", name: "Bob" })],
          lobbyConfig: null,
        });
      });

      // Nothing yet — the captain's own value has not replicated.
      expect(screen.queryByText("Select Mission")).not.toBeInTheDocument();

      act(() => {
        ws.simulateMessage({ type: "lobby_config_updated", config: { mission: 1 } });
      });

      expect(screen.getByText("Select Mission")).toBeInTheDocument();
      // Mission 1 is the only one unlocked for a fresh profile here, so it
      // renders as a real (disabled) button rather than the locked
      // placeholder div other missions would.
      expect(screen.getByRole("button", { name: /Mission 1/ })).toBeDisabled();
    });
  });

  // #432 — Wire's non-host mid-game leave: an exit from the active game
  // that didn't exist before this, gated behind a warning (heavier than
  // Flip's plain confirm, #434) since it's destructive for everyone else
  // still at the table.
  describe("active-game leave warning (#432)", () => {
    function renderActiveGame(localProfileId: "p1" | "p2") {
      render(<GameClient devSeat joinCode="ABC123" profileId={localProfileId} playerName={localProfileId === "p1" ? "Alice" : "Bob"} />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      const activeGame = makeGame({ id: "g1", status: "active", captainId: "p1", currentTurnPlayerId: "p1" });
      const players = [makePlayer({ id: "p1", name: "Alice" }), makePlayer({ id: "p2", name: "Bob" })];

      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: activeGame,
          players,
          wires: [],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: localProfileId,
        });
      });
      return ws;
    }

    it("renders a Leave affordance in the active game", () => {
      renderActiveGame("p2");
      expect(screen.getByRole("button", { name: "Leave" })).toBeInTheDocument();
    });

    it("clicking Leave opens the warning rather than leaving immediately", () => {
      const ws = renderActiveGame("p2");
      fireEvent.click(screen.getByRole("button", { name: "Leave" }));

      expect(screen.getByRole("alertdialog")).toBeInTheDocument();
      expect(ws.send).not.toHaveBeenCalled();
    });

    it("shows the non-captain copy (mission ends, room stays open) for a non-host", () => {
      renderActiveGame("p2");
      fireEvent.click(screen.getByRole("button", { name: "Leave" }));
      expect(screen.getByText(/end the mission for everyone/i)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "End the Mission" })).toBeInTheDocument();
    });

    it("shows the captain copy (room closes for everyone) for the host", () => {
      renderActiveGame("p1");
      fireEvent.click(screen.getByRole("button", { name: "Leave" }));
      expect(screen.getByText(/close the room for everyone/i)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Close the Room" })).toBeInTheDocument();
    });

    it("Cancel closes the warning without sending leave_game or navigating", () => {
      const ws = renderActiveGame("p2");
      // mockPush isn't reset between tests in this file (no
      // beforeEach(mockPush.mockClear())) — assert the call COUNT is
      // unchanged rather than "never called", so this doesn't depend on
      // whether an earlier test in the same run already navigated.
      const pushCallsBefore = mockPush.mock.calls.length;
      fireEvent.click(screen.getByRole("button", { name: "Leave" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(ws.send).not.toHaveBeenCalled();
      expect(mockPush.mock.calls.length).toBe(pushCallsBefore);
    });

    it("confirming sends leave_game and routes to /play, same as the lobby's leave", () => {
      const ws = renderActiveGame("p2");
      fireEvent.click(screen.getByRole("button", { name: "Leave" }));
      fireEvent.click(screen.getByRole("button", { name: "End the Mission" }));

      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "leave_game" }));
      expect(mockPush).toHaveBeenCalledWith("/play");
    });
  });

  // #432 — the remaining-players' side: the mission ended but the room
  // survives, so dismissing reveals the Lobby rather than navigating away
  // (contrast with room_closed's "Back to Play" navigation).
  describe("mission-ended interstitial, room survives (#432)", () => {
    it("shows the interstitial instead of the lobby when a non-host leave ends the mission", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      const activeGame = makeGame({ id: "g1", status: "active", captainId: "p1", currentTurnPlayerId: "p1" });
      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: activeGame,
          players: [makePlayer({ id: "p1", name: "Alice" }), makePlayer({ id: "p2", name: "Bob" })],
          wires: [],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });
      expect(screen.getByText("Your turn — choose an action")).toBeInTheDocument();

      act(() => {
        ws.simulateMessage({ type: "player_left", playerId: "p2", playerName: "Bob", gameEnded: true });
      });
      // The reset-to-waiting game_state that #432's server side sends right
      // after player_left — the interstitial must still show even once the
      // room has already reset underneath it.
      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });

      expect(screen.getByText("Mission Ended")).toBeInTheDocument();
      expect(screen.getByText("Bob left. The mission has ended.")).toBeInTheDocument();
      expect(screen.queryByText("Game Lobby")).not.toBeInTheDocument();
    });

    it("dismissing the interstitial reveals the lobby underneath, no navigation", () => {
      render(<GameClient devSeat joinCode="ABC123" profileId="p1" playerName="Alice" />);
      act(() => vi.advanceTimersByTime(0));
      const ws = getWs();

      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({ id: "g1", status: "active", captainId: "p1", currentTurnPlayerId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" }), makePlayer({ id: "p2", name: "Bob" })],
          wires: [],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });
      act(() => {
        ws.simulateMessage({ type: "player_left", playerId: "p2", playerName: "Bob", gameEnded: true });
      });
      act(() => {
        ws.simulateMessage({
          type: "game_state", lobbyConfig: null,
          candidates: [],
          game: makeGame({ id: "g1", status: "waiting", captainId: "p1" }),
          players: [makePlayer({ id: "p1", name: "Alice" })],
          wires: [],
          infoTokens: [],
          validationTokens: [],
          localPlayerId: "p1",
        });
      });
      expect(screen.getByText("Mission Ended")).toBeInTheDocument();

      // See the Cancel test above: mockPush isn't reset between tests here.
      const pushCallsBefore = mockPush.mock.calls.length;
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));

      expect(screen.queryByText("Mission Ended")).not.toBeInTheDocument();
      expect(screen.getByText("Game Lobby")).toBeInTheDocument();
      expect(mockPush.mock.calls.length).toBe(pushCallsBefore);
    });
  });
});
