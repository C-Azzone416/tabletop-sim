"use client";

import { useState } from "react";
import type {
  Game,
  Player,
  Wire,
  InfoToken,
  ValidationToken,
  ServerMessage,
} from "@tabletop/shared";
import { PlayerRack } from "./PlayerRack";
import { ValidationTracker } from "./ValidationTracker";
import { TurnIndicator } from "./TurnIndicator";
import { ActionPanel, type ActionMode } from "./ActionPanel";
import { ReconnectingBadge } from "./ReconnectingBadge";
import { wireLabel, wireName, wireNumber } from "../lib/wireName";

interface GameBoardProps {
  game: Game;
  players: Player[];
  wires: Wire[];
  infoTokens: InfoToken[];
  validationTokens: ValidationToken[];
  localPlayerId: string;
  lastTurnResult: Extract<ServerMessage, { type: "turn_result" }> | null;
  pendingDualCut: Extract<ServerMessage, { type: "dual_cut_proposed" }> | null;
  pendingDualCutCorrect: Extract<ServerMessage, { type: "dual_cut_correct" }> | null;
  onProposeDualCut: (targetWireId: string, guessedValue: string) => void;
  onRespondDualCut: (accepted: boolean) => void;
  onCompleteDualCut: (ownWireId: string) => void;
  onSoloCut: (wireValue: string) => void;
  onDoubleDetector: (targetWireId: string, targetWireId2: string) => void;
  onRevealReds: () => void;
  /** #448 — player ids to show a "Reconnecting…" badge for, already past the display-delay threshold (GameClient owns that timing via useDelayedIds). Omit or leave empty outside active play — e.g. GameBoard's own game-over usage never needs it. */
  reconnectingPlayerIds?: readonly string[];
}

export function GameBoard({
  game,
  players,
  wires,
  infoTokens,
  validationTokens,
  localPlayerId,
  lastTurnResult,
  pendingDualCut,
  pendingDualCutCorrect,
  onProposeDualCut,
  onRespondDualCut,
  onCompleteDualCut,
  onSoloCut,
  onDoubleDetector,
  onRevealReds,
  reconnectingPlayerIds = [],
}: GameBoardProps) {
  const isMyTurn = game.currentTurnPlayerId === localPlayerId;
  const localPlayer = players.find((p) => p.id === localPlayerId);
  const isDoubleDetector = lastTurnResult?.turn.actionType === "double_detector";

  const [actionMode, setActionMode] = useState<ActionMode>("idle");

  // Step 1: dual cut — which wire was clicked (the guess popup is open while
  // one is set) + the guess typed so far
  const [dualCutWireId, setDualCutWireId] = useState<string | null>(null);
  const [dualCutGuess, setDualCutGuess] = useState("");

  // Solo Cut: the wire that was picked. It stands for every wire it covers.
  const [soloCutWireId, setSoloCutWireId] = useState<string | null>(null);

  const resetAction = () => {
    setActionMode("idle");
    setDualCutWireId(null);
    setDualCutGuess("");
    setSoloCutWireId(null);
  };

  // Step 1: proposer clicks an opponent wire tile → open guess popup
  const handleOpponentWireClick = (wireId: string) => {
    setDualCutWireId(wireId);
    setDualCutGuess("");
  };

  const handleDualCutGuessSubmit = () => {
    if (dualCutWireId && dualCutGuess.trim()) {
      onProposeDualCut(dualCutWireId, dualCutGuess.trim());
      resetAction();
    }
  };

  const handleDualCutGuessCancel = () => {
    setDualCutWireId(null);
    setDualCutGuess("");
  };

  const localWires = wires
    .filter((w) => w.playerId === localPlayerId && w.status === "hidden")
    .sort((a, b) => a.rackPosition - b.rackPosition);

  // Solo Cut (#265): a yellow wire covers every yellow wire, a blue one every
  // wire of its number. Only the server knows whether anyone else holds more.
  const soloCutWire = localWires.find((w) => w.id === soloCutWireId);
  const soloCutWires = soloCutWire
    ? localWires.filter((w) =>
        w.color === soloCutWire.color && (w.color === "yellow" || w.value === soloCutWire.value))
    : [];

  const handleOwnWireClick = (wireId: string) => {
    setSoloCutWireId(soloCutWires.some((w) => w.id === wireId) ? null : wireId);
  };

  const handleSoloCutConfirm = () => {
    if (soloCutWire?.value) {
      onSoloCut(soloCutWire.color === "yellow" ? "YELLOW" : soloCutWire.value);
      resetAction();
    }
  };

  // Dual cut state derivations
  const isProposer = pendingDualCut?.proposingPlayerId === localPlayerId;
  const isTarget = pendingDualCut?.targetPlayerId === localPlayerId;
  const pendingTargetPlayer = players.find((p) => p.id === pendingDualCut?.targetPlayerId);
  const pendingProposerPlayer = players.find((p) => p.id === pendingDualCut?.proposingPlayerId);
  const pendingCutWire = wires.find((w) => w.id === pendingDualCut?.targetWireId);
  const dualCutTargetWire = wires.find((w) => w.id === dualCutWireId);
  const dualCutTargetOwner = players.find((p) => p.id === dualCutTargetWire?.playerId);

  // Step 3: proposer picks own wire after correct guess
  const isCompletingDualCut = !!(pendingDualCutCorrect && isProposer);
  const localStands = [...new Set(wires.filter((w) => w.playerId === localPlayerId).map((w) => w.stand))].sort();

  return (
    // pt-14 clears the fixed JoinCodeBadge (top-4 left-4) — GameClient
    // renders it as a sibling overlay, so this content needs enough top
    // clearance on its own; the tighter gap-3/p-3 elsewhere is #159's
    // density pass (action panel visible without scrolling).
    <div className="flex flex-col gap-3 p-3 pt-14">
      {/* Status bar */}
      <div className="grid grid-cols-3 items-center gap-4">
        <TurnIndicator
          currentTurnPlayerId={game.currentTurnPlayerId}
          localPlayerId={localPlayerId}
          players={players}
        />
        <div className="flex justify-center">
          <ValidationTracker
            validationTokens={validationTokens}
            missionNumber={game.mission}
          />
        </div>
        <div className="flex justify-end">
          <DetonatorDisplay
            position={game.detonatorPosition}
            max={game.detonatorMax}
          />
        </div>
      </div>

      {/* Last turn result */}
      {lastTurnResult && (
        <div
          className={`rounded-cab px-4 py-2 text-center text-sm ${
            lastTurnResult.turn.result === "success"
              ? "bg-success/10 text-success"
              : lastTurnResult.turn.result === "fail"
                ? "bg-warning/20 text-warning-ink"
                : "bg-danger/10 text-danger"
          }`}
        >
          {lastTurnResult.turn.result === "success" &&
            (isDoubleDetector ? "Wires match!" : "Wire cut successfully!")}
          {lastTurnResult.turn.result === "fail" &&
            (isDoubleDetector ? "Wires don't match." : "Wrong guess — detonator advances!")}
          {lastTurnResult.turn.result === "explosion" && "BOOM!"}
        </div>
      )}

      {/* Dual cut: waiting indicator for proposer while owner responds */}
      {pendingDualCut && isProposer && !pendingDualCutCorrect && pendingTargetPlayer && (
        <div className="rounded-cab bg-info/10 px-4 py-3 text-center text-sm text-info">
          Waiting for {pendingTargetPlayer.name} to respond to your guess…
        </div>
      )}

      {/* Player racks — fixed seat order, not local-player-first (#148):
          matches SetupPhase's existing layout so switching seats via the
          dev panel doesn't rearrange the board differently between phases.
          "Your Rack" / player name labeling below still reflects whichever
          seat is currently selected. */}
      <div className="space-y-2">
        {players.map((player) => {
          const playerWires = wires
            .filter((w) => w.playerId === player.id)
            .sort((a, b) => a.rackPosition - b.rackPosition);
          const isLocal = player.id === localPlayerId;

          const isDualCutTarget = !isLocal && isMyTurn && actionMode === "dual_cut";
          const isSoloCutLocal = isLocal && isMyTurn && actionMode === "solo_cut";

          const dualCutSelectableIds = isDualCutTarget
            ? playerWires.filter((w) => w.status === "hidden").map((w) => w.id)
            : undefined;

          const soloCutSelectableIds = isSoloCutLocal
            ? localWires.filter((w) => w.value !== null && w.color !== "red").map((w) => w.id)
            : undefined;

          // Highlight the pending dual cut target wire
          const pendingDualCutSelectedId =
            pendingDualCut && player.id === pendingDualCut.targetPlayerId
              ? pendingDualCut.targetWireId
              : null;

          const isActiveTurn = player.id === game.currentTurnPlayerId;

          return (
            <div key={player.id}>
              {/* #448 — flex-wrap added: "You"/name + Captain + Active +
                  Reconnecting… can now legitimately be 4 items on one row
                  (a captain reconnecting on their own active turn), which
                  a bare `flex` would squeeze or overflow at 400px rather
                  than wrap. Matches PlayerRack's own C6-cited wrap-first
                  preference for the same class of problem. */}
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <span
                  className={
                    isLocal
                      ? "text-base font-bold text-accent"
                      : "text-sm font-medium text-ink-muted"
                  }
                >
                  {isLocal ? "You" : player.name}
                </span>
                {player.id === game.captainId && (
                  <span className="text-xs text-ink-muted">Captain</span>
                )}
                {/* #159 item 3: active-turn flag must be unmistakable — solid
                    fill rather than a light tint, since whose-turn-it-is is
                    exactly the ambiguity #149 filed against. --warning is the
                    platform's active-turn/active-seat color (DESIGN-APPENDIX
                    §7 seat chip rules). */}
                {isActiveTurn && (
                  <span className="rounded-cab bg-warning px-2 py-0.5 text-xs font-semibold text-warning-ink shadow-print-sm">
                    Active
                  </span>
                )}
                {reconnectingPlayerIds.includes(player.id) && <ReconnectingBadge />}
              </div>
              <PlayerRack
                wires={playerWires}
                isLocal={isLocal}
                selectedWireId={pendingDualCutSelectedId ?? (isDualCutTarget ? dualCutWireId : null)}
                selectedWireIds={isSoloCutLocal ? soloCutWires.map((w) => w.id) : undefined}
                selectableWireIds={dualCutSelectableIds ?? soloCutSelectableIds}
                onSelectWire={
                  isDualCutTarget
                    ? handleOpponentWireClick
                    : isSoloCutLocal
                      ? handleOwnWireClick
                      : undefined
                }
                infoTokens={infoTokens}
              />
            </div>
          );
        })}
      </div>

      {/* Action panel — hidden while a dual cut is in flight (pending or completing) */}
      {!pendingDualCut && (
        <ActionPanel
          isMyTurn={isMyTurn}
          wires={wires}
          localPlayerId={localPlayerId}
          doubleDetectorUsed={localPlayer?.doubleDetectorUsed ?? false}
          hasRedWires={game.mission >= 5}
          mode={actionMode}
          onSetMode={setActionMode}
          onCancel={resetAction}
          soloCutWires={soloCutWires}
          onSoloCutConfirm={handleSoloCutConfirm}
          onDoubleDetector={onDoubleDetector}
          onRevealReds={onRevealReds}
        />
      )}

      {/* Step 1: Dual Cut guess popup (proposer enters value guess) */}
      {dualCutTargetWire && dualCutTargetOwner && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={handleDualCutGuessCancel}
        >
          <div
            className="w-80 rounded-cab border-2 border-outline bg-surface-raised p-6 shadow-print-md"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="mb-1 text-base font-semibold text-ink">Dual Cut</h2>
            <p className="mb-4 text-sm text-ink-muted">
              Guess the value of {dualCutTargetOwner.name}&apos;s {wireName(dualCutTargetWire, wires)}.
            </p>
            <input
              type="text"
              value={dualCutGuess}
              onChange={(e) => setDualCutGuess(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleDualCutGuessSubmit()}
              placeholder="Enter value…"
              autoFocus
              className="mb-4 w-full rounded-cab border-2 border-outline bg-surface px-3 py-2 text-sm text-ink focus:outline-none"
            />
            <div className="flex gap-3">
              <button
                onClick={handleDualCutGuessCancel}
                className="press flex-1 rounded-cab border-2 border-outline bg-surface-raised px-4 py-2 text-sm font-bold text-ink shadow-print-sm"
              >
                Cancel
              </button>
              <button
                onClick={handleDualCutGuessSubmit}
                disabled={!dualCutGuess.trim()}
                className="press flex-1 rounded-cab border-2 border-outline bg-accent px-4 py-2 text-sm font-bold text-accent-ink shadow-print-sm disabled:opacity-50"
              >
                Propose Cut
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Step 2: Owner confirm/deny popup */}
      {isTarget && pendingDualCut && !pendingDualCutCorrect && pendingProposerPlayer && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="w-80 rounded-cab border-2 border-outline bg-surface-raised p-6 shadow-print-md">
            <h2 className="mb-1 text-base font-semibold text-ink">
              Dual Cut — Incoming Guess
            </h2>
            <p className="mb-6 text-sm text-ink-muted">
              {pendingProposerPlayer.name} guesses your{" "}
              {pendingCutWire ? wireName(pendingCutWire, wires) : `wire #${pendingDualCut.targetWireRackPosition}`} has value{" "}
              <span className="font-semibold text-ink">
                {pendingDualCut.guessedValue}
              </span>
              . Is that correct?
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => onRespondDualCut(false)}
                className="press flex-1 rounded-cab border-2 border-danger px-4 py-2 text-sm font-bold text-danger hover:bg-danger/10"
              >
                No
              </button>
              <button
                onClick={() => onRespondDualCut(true)}
                className="press flex-1 rounded-cab border-2 border-outline bg-accent px-4 py-2 text-sm font-bold text-accent-ink shadow-print-sm"
              >
                Yes
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Step 3: Proposer picks own matching wire after correct guess */}
      {isCompletingDualCut && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="flex max-h-[calc(100dvh-2rem)] w-80 flex-col rounded-cab border-2 border-outline bg-surface-raised p-6 shadow-print-md">
            <h2 className="mb-1 text-base font-semibold text-ink">
              Correct Guess!
            </h2>
            <p className="mb-4 text-sm text-ink-muted">
              Pick a matching wire from your rack to cut both.
            </p>
            <div className="flex flex-col gap-3 overflow-y-auto">
              {localStands.map((stand) => (
                <div key={stand}>
                  {localStands.length > 1 && (
                    <p className="mb-1 text-xs font-medium text-ink-muted">Stand {stand}</p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    {localWires.filter((w) => w.stand === stand).map((w) => (
                      <button
                        key={w.id}
                        onClick={() => onCompleteDualCut(w.id)}
                        aria-label={wireLabel(w, wires)}
                        className="press min-w-20 rounded-cab border-2 border-outline px-2 py-2 text-sm text-ink hover:border-accent hover:bg-accent/10"
                      >
                        Wire #{wireNumber(w, wires)}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function DetonatorDisplay({
  position,
  max,
}: {
  position: number;
  max: number;
}) {
  // #143 (Caroline, 2026-07-23): lives count DOWN in the UI — players start
  // with `max` lives and lose one per wrong guess, reaching 0 = loss. The
  // internal model (detonatorPosition counting up to detonatorMax) is
  // mathematically identical, so this is a display-only transform; nothing
  // server-side changes.
  const livesRemaining = max - position;
  const urgent = livesRemaining <= 1;
  const warning = !urgent && livesRemaining <= Math.floor(max / 2);

  const colorClass = urgent
    ? "text-danger font-bold"
    : warning
      ? "text-warning-ink"
      : "text-ink-muted";

  return (
    <div className="flex flex-col items-center gap-2">
      <h3 className="text-sm font-medium uppercase tracking-wide text-ink-muted">
        Lives
      </h3>
      <span className={`text-sm tabular-nums ${colorClass}`}>
        {livesRemaining} / {max}
      </span>
    </div>
  );
}
