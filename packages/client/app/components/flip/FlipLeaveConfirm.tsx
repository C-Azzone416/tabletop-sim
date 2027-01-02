"use client";

import { getGameById } from "@tabletop/shared";

interface FlipLeaveConfirmProps {
  isCaptain: boolean;
  seatedCount: number;
  onConfirm: () => void;
  onCancel: () => void;
}

export function FlipLeaveConfirm({ isCaptain, seatedCount, onConfirm, onCancel }: FlipLeaveConfirmProps) {
  const minimum = getGameById("flip")?.minPlayers ?? 3;
  const closesRoom = isCaptain || seatedCount - 1 < minimum;
  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center px-4 ${closesRoom ? "bg-black/60" : "bg-black/30"}`}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="flip-leave-confirm-heading"
    >
      <div className="w-full max-w-xs rounded-cab border-2 border-outline bg-surface-raised p-5 text-center shadow-print-md">
        <h2
          id="flip-leave-confirm-heading"
          className={`text-lg font-bold ${closesRoom ? "text-danger" : "text-ink"}`}
        >
          Leave the game?
        </h2>
        {closesRoom ? (
          <p className="mt-2 text-sm text-ink-muted">
            {isCaptain ? "You're the host." : `Flip needs at least ${minimum} players.`} Leaving now will{" "}
            <span className="font-semibold text-ink">close the room for everyone</span> — the other
            players will be disconnected and this game cannot be continued.
          </p>
        ) : (
          <p className="mt-2 text-sm text-ink-muted">
            Play continues for everyone else — you&apos;ll just be marked as left.
          </p>
        )}
        <div className="mt-5 flex gap-3">
          <button
            type="button"
            onClick={onCancel}
            className="press flex-1 min-h-11 rounded-cab border-2 border-outline px-4 py-2 text-sm font-bold text-ink hover:bg-surface"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`press flex-1 min-h-11 rounded-cab border-2 border-outline px-4 py-2 text-sm font-bold shadow-print-sm ${
              closesRoom ? "bg-danger text-accent-ink" : "bg-accent text-accent-ink"
            }`}
          >
            {closesRoom ? "Close the Room" : "Leave"}
          </button>
        </div>
      </div>
    </div>
  );
}
