"use client";

import type { Wire as WireType, InfoToken } from "@tabletop/shared";
import { Wire } from "./Wire";

interface PlayerRackProps {
  /** One player's wires, in rack order. */
  wires: WireType[];
  isLocal: boolean;
  selectedWireId?: string | null;
  selectedWireIds?: string[];
  selectableWireIds?: string[];
  onSelectWire?: (wireId: string) => void;
  infoTokens: InfoToken[];
}

export function PlayerRack({
  wires,
  isLocal,
  selectedWireId,
  selectedWireIds,
  selectableWireIds,
  onSelectWire,
  infoTokens,
}: PlayerRackProps) {
  // #554 — each stand is its own sorted row, never merged with the next.
  const stands = [...new Set(wires.map((wire) => wire.stand))].sort((a, b) => a - b);

  // C6 "Dense private state" (DESIGN.md:44, issue #244). A bare `flex` row does
  // not wrap: measured at 360px with 12 wires, wire tiles carry no `shrink-0`,
  // so flexbox silently squeezed them from 48px to 23px, half the 44x44
  // tap-target floor. (Pending info-token chips do set `shrink-0`, so a rack
  // holding those overflowed instead. Same contract, two symptoms, one fix.)
  // Wrapping is C6's stated first preference: more rows, tiles back at their
  // full 48px, nothing overlapping.
  const className = `flex flex-wrap gap-1.5 rounded-cab border-2 p-2 transition-colors ${
    // "Yellow means yours" (DESIGN.md) — the private surface is the only
    // one painted --game-rack; that's the privacy signal, so this must
    // never share styling with any other player's (shared/public) view.
    isLocal
      ? "border-game-rack-border bg-game-rack"
      : "border-outline/20 bg-game-table"
  }`;

  const renderWire = (wire: WireType) => (
    <Wire
      key={wire.id}
      wire={wire}
      isLocal={isLocal}
      isSelected={selectedWireId === wire.id || !!selectedWireIds?.includes(wire.id)}
      isSelectable={!!selectableWireIds?.includes(wire.id)}
      onSelect={onSelectWire && selectableWireIds?.includes(wire.id) ? () => onSelectWire(wire.id) : undefined}
      infoTokens={infoTokens.filter((t) => t.wireId === wire.id)}
    />
  );

  if (stands.length < 2) {
    return <div data-testid="player-rack" className={className}>{wires.map(renderWire)}</div>;
  }
  return (
    <div data-testid="player-rack" className="space-y-3">
      {stands.map((stand) => (
        <div key={stand} role="group" aria-label={`Stand ${stand}`}>
          <p className="mb-1 text-xs text-ink-muted">Stand {stand}</p>
          <div data-testid="rack-stand" className={className}>
            {wires.filter((wire) => wire.stand === stand).map(renderWire)}
          </div>
        </div>
      ))}
    </div>
  );
}
