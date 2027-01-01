import type { Wire } from "@tabletop/shared";

/**
 * How to point at a wire: "wire #3", or "stand 2, wire #3" when its owner has
 * two stands (#554). Counted from the left of the stand, as on screen.
 */
export function wireName(wire: Wire, wires: readonly Wire[]): string {
  const hand = wires.filter((w) => w.playerId === wire.playerId);
  if (hand.every((w) => w.stand === wire.stand)) return `wire #${wire.rackPosition}`;
  const number = hand.filter((w) => w.stand === wire.stand && w.rackPosition <= wire.rackPosition).length;
  return `stand ${wire.stand}, wire #${number}`;
}

/** The same, to start a label: "Wire #3", "Stand 2, wire #3". */
export function wireLabel(wire: Wire, wires: readonly Wire[]): string {
  const name = wireName(wire, wires);
  return name[0].toUpperCase() + name.slice(1);
}
