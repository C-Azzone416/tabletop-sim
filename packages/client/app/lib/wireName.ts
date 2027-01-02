import type { Wire } from "@tabletop/shared";

const isOnlyStand = (wire: Wire, wires: readonly Wire[]) =>
  wires.every((w) => w.playerId !== wire.playerId || w.stand === wire.stand);

/** A wire's place on its stand, counted from the left as on screen. */
export function wireNumber(wire: Wire, wires: readonly Wire[]): number {
  if (isOnlyStand(wire, wires)) return wire.rackPosition;
  return wires.filter((w) =>
    w.playerId === wire.playerId && w.stand === wire.stand && w.rackPosition <= wire.rackPosition).length;
}

/**
 * How to point at a wire: "wire #3", or "stand 2, wire #3" when its owner has
 * two stands (#554).
 */
export function wireName(wire: Wire, wires: readonly Wire[]): string {
  const name = `wire #${wireNumber(wire, wires)}`;
  return isOnlyStand(wire, wires) ? name : `stand ${wire.stand}, ${name}`;
}

/** The same, to start a label: "Wire #3", "Stand 2, wire #3". */
export function wireLabel(wire: Wire, wires: readonly Wire[]): string {
  const name = wireName(wire, wires);
  return name[0].toUpperCase() + name.slice(1);
}
