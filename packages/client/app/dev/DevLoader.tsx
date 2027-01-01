"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { signIn } from "next-auth/react";
import { GAME_REGISTRY, type GameId } from "@tabletop/shared";
import { SERVER_URL, apiHeaders, postJson } from "../lib/serverApi";

interface FlipScenario {
  name: string;
  summary: string;
}

// #370 gave /dev/seed a gameType branch for 'flip' only — every other
// registered id still falls through to the Wire mission-seed path
// regardless of what gameType it's told, which would silently mislabel a
// game (#385/#384). So this UI only offers ids the endpoint actually
// branches on, not every GAME_REGISTRY entry — Spades stays off this list
// until seedDevGame grows a branch for it, even though it's registered.
const DEV_SEEDABLE_IDS: readonly GameId[] = ["wire-game", "flip"];
const SEEDABLE_GAMES = GAME_REGISTRY.filter((g) => DEV_SEEDABLE_IDS.includes(g.id));

interface SelectFieldProps {
  id: string;
  label: string;
  value: string | number;
  onChange: (value: string) => void;
  options: { value: string | number; label: string; title?: string }[];
}

function SelectField({ id, label, value, onChange, options }: SelectFieldProps) {
  return (
    <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        style={{ padding: "4px 8px" }}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value} title={o.title}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export function DevLoader() {
  const router = useRouter();
  const [gameType, setGameType] = useState<GameId>("wire-game");
  const [mission, setMission] = useState(1);
  const flipEntry = GAME_REGISTRY.find((g) => g.id === "flip")!;
  const [flipPlayerCount, setFlipPlayerCount] = useState(
    Math.min(4, flipEntry.maxPlayers),
  );
  const [flipScenario, setFlipScenario] = useState("");
  const [flipScenarios, setFlipScenarios] = useState<FlipScenario[]>([]);
  const [seeding, setSeeding] = useState(false);
  const [seedError, setSeedError] = useState("");

  const [advanceJoinCode, setAdvanceJoinCode] = useState("");
  const [advancing, setAdvancing] = useState(false);
  const [advanceResult, setAdvanceResult] = useState("");
  const [advanceError, setAdvanceError] = useState("");

  // Catalogue-only fetch (#370's GET /dev/flip-scenarios) — populates the
  // dropdown before an engine exists to actually run one, per that route's
  // own comment. Fetched once; the list doesn't change at runtime.
  useEffect(() => {
    fetch(`${SERVER_URL}/dev/flip-scenarios`, { headers: apiHeaders() })
      .then((res) => (res.ok ? res.json() : { scenarios: [] }))
      .then((data) => setFlipScenarios(data.scenarios ?? []))
      .catch(() => setFlipScenarios([]));
  }, []);

  async function handleSeed() {
    setSeeding(true);
    setSeedError("");
    try {
      const body =
        gameType === "flip"
          ? {
              gameType: "flip",
              playerCount: flipPlayerCount,
              scenario: flipScenario || undefined,
            }
          : { mission };

      const res = await postJson("/dev/seed", body);
      if (!res.ok) throw new Error(`Seed failed: ${res.status}`);
      const { joinCode, profileId, playerName, players } = await res.json();
      await signIn("credentials", { name: playerName, redirect: false });
      const seatOptions = encodeURIComponent(JSON.stringify(players ?? []));
      router.push(
        `/game/${joinCode}?profileId=${profileId}&playerName=${encodeURIComponent(playerName)}&seatOptions=${seatOptions}`
      );
    } catch (err) {
      setSeedError(err instanceof Error ? err.message : "Seed failed");
      setSeeding(false);
    }
  }

  async function handleAdvance() {
    setAdvancing(true);
    setAdvanceResult("");
    setAdvanceError("");
    try {
      const res = await postJson("/dev/advance-turn", { joinCode: advanceJoinCode });
      if (!res.ok) throw new Error(`Advance failed: ${res.status}`);
      const data = await res.json();
      setAdvanceResult(
        data.currentPlayerName
          ? `Now: ${data.currentPlayerName}'s turn`
          : "Turn advanced"
      );
    } catch (err) {
      setAdvanceError(err instanceof Error ? err.message : "Advance failed");
    } finally {
      setAdvancing(false);
    }
  }

  return (
    <div style={{ padding: 32, fontFamily: "monospace", maxWidth: 480 }}>
      <h1 style={{ marginBottom: 24 }}>Dev Test Panel</h1>

      <section style={{ marginBottom: 32 }}>
        <h2 style={{ marginBottom: 12 }}>Seed Game</h2>

        <SelectField
          id="game-type-select"
          label="Game:"
          value={gameType}
          onChange={(value) => setGameType(value as GameId)}
          options={SEEDABLE_GAMES.map((g) => ({ value: g.id, label: g.displayName }))}
        />

        {gameType === "wire-game" ? (
          <SelectField
            id="mission-select"
            label="Mission:"
            value={mission}
            onChange={(value) => setMission(Number(value))}
            options={[1, 2, 3, 4, 5, 6, 7, 8].map((m) => ({ value: m, label: `Mission ${m}` }))}
          />
        ) : (
          <>
            <SelectField
              id="flip-players-select"
              label="Players:"
              value={flipPlayerCount}
              onChange={(value) => setFlipPlayerCount(Number(value))}
              options={Array.from(
                { length: flipEntry.maxPlayers - flipEntry.minPlayers + 1 },
                (_, i) => flipEntry.minPlayers + i,
              ).map((n) => ({ value: n, label: `${n} players` }))}
            />
            <SelectField
              id="flip-scenario-select"
              label="Scenario:"
              value={flipScenario}
              onChange={setFlipScenario}
              options={[
                { value: "", label: "Random deal (no scenario)" },
                ...flipScenarios.map((s) => ({ value: s.name, label: s.name, title: s.summary })),
              ]}
            />
          </>
        )}

        <div style={{ marginBottom: 8 }}>
          <button
            onClick={handleSeed}
            disabled={seeding}
            style={{ padding: "4px 12px" }}
          >
            {seeding ? "Starting…" : "Seed Game"}
          </button>
        </div>
        {seedError && <p style={{ color: "red" }}>{seedError}</p>}
      </section>

      <section>
        <h2 style={{ marginBottom: 12 }}>Advance Turn</h2>
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
          <label htmlFor="joincode-input">Join Code:</label>
          <input
            id="joincode-input"
            value={advanceJoinCode}
            onChange={(e) => setAdvanceJoinCode(e.target.value)}
            placeholder="ABC123"
            style={{ padding: "4px 8px", width: 100 }}
          />
          <button
            onClick={handleAdvance}
            disabled={advancing || !advanceJoinCode.trim()}
            style={{ padding: "4px 12px" }}
          >
            {advancing ? "Advancing…" : "Advance Turn"}
          </button>
        </div>
        {advanceResult && <p style={{ color: "green" }}>{advanceResult}</p>}
        {advanceError && <p style={{ color: "red" }}>{advanceError}</p>}
      </section>
    </div>
  );
}
