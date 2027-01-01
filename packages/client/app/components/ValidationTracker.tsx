"use client";

import type { ValidationToken } from "@tabletop/shared";
import { MISSION_CONFIGS } from "@tabletop/shared";

interface ValidationTrackerProps {
  validationTokens: ValidationToken[];
  missionNumber: number;
}

// #153 (Caroline, 2026-07-23): validation completion states are green
// throughout, no per-wire-color coding — outline + number while pending,
// solid fill once a number fully validates. Pairs with #143's lives
// countdown as game-status clarity work.
export function ValidationTracker({
  validationTokens,
  missionNumber,
}: ValidationTrackerProps) {
  const config = MISSION_CONFIGS[missionNumber] ?? MISSION_CONFIGS[1];
  const validatedKeys = new Set(
    validationTokens.map((t) => `${t.wireColor}-${t.wireValue}`)
  );

  const blueSlots = config.wireGroups
    .filter((group) => group.color === "blue")
    .flatMap((group) => group.values.map((value) => ({ color: group.color, value: String(value) })));
  // #254 — yellow/red values are drawn at random per game (#190 Phase A), so
  // mission config can't say which slots to outline in advance. Each one
  // appears, already filled, once its validation token does.
  const colorSlots = validationTokens
    .filter((token) => token.wireColor !== "blue")
    .map((token) => ({ color: token.wireColor, value: token.wireValue }))
    .sort((a, b) => Number(a.value) - Number(b.value));

  return (
    <div className="flex flex-col items-center gap-2">
      <h3 className="text-sm font-medium uppercase tracking-wide text-ink-muted">
        Validated
      </h3>
      <div className="flex flex-wrap gap-x-3 gap-y-2">
        {[...blueSlots, ...colorSlots].map(({ color, value }) => {
          const key = `${color}-${value}`;
          return (
            <div
              key={key}
              title={`${color} ${value}`}
              className={`flex h-10 w-10 items-center justify-center rounded-cab border-2 font-bold transition-all ${
                // #153: validation is green throughout — this game's success
                // color and its p4 seat color are the same green, so reuse
                // the seat token pair for guaranteed-readable fill contrast.
                validatedKeys.has(key)
                  ? "border-p4 bg-p4 text-p4-ink"
                  : "border-p4 bg-game-table text-p4"
              }`}
            >
              {value}
            </div>
          );
        })}
      </div>
    </div>
  );
}
