import type { FlipCardInstance, FlipPlayer, FlipPlayerState } from './types';

export function requireValidPlayers(players: readonly FlipPlayer[]): void {
  // #436 — deliberately left at 2, not raised to match the platform
  // registry's floor of 3. This package is a rules implementation: Flip's
  // rules genuinely work at 2 players, which is a true property of the
  // game. The registry's minimum of 3 is product policy, not a rule, and
  // belongs at that layer (@tabletop/shared's game-registry.ts) — encoding
  // it here would conflate the two. engine.createGame validates every
  // create_game against the registry's [min,max] before a room ever
  // reaches startFlipGame (both the WS handler and /dev/seed funnel
  // through it), so there is no reachable path to a 2-player Flip room
  // regardless of this being more permissive. Do not "fix" this to 3 in a
  // future dead-code/consistency sweep.
  if (players.length < 2 || players.length > 5) {
    throw new RangeError('Flip requires between two and five players');
  }
  if (new Set(players.map((player) => player.id)).size !== players.length) {
    throw new Error('player ids must be unique');
  }
}

/** True if `hand` already contains a number card equal to `value`. */
export function isDuplicateNumber(hand: readonly FlipCardInstance[], value: number): boolean {
  return hand.some((card) => card.kind === 'number' && card.value === value);
}

/** Players eligible as a Freeze or Flip 3 target: active only. */
export function eligibleTargets(players: readonly FlipPlayerState[]): readonly FlipPlayerState[] {
  return players.filter((player) => player.status === 'active');
}

/**
 * Next active seat strictly after `fromIndex`, walking clockwise, or null if
 * no seat is active (the round is over).
 */
export function nextActiveSeatIndex(players: readonly FlipPlayerState[], fromIndex: number): number | null {
  for (let step = 1; step <= players.length; step += 1) {
    const candidate = (fromIndex + step) % players.length;
    if (players[candidate]!.status === 'active') return candidate;
  }
  return null;
}

export function playerIndex(players: readonly FlipPlayerState[], playerId: string): number {
  const index = players.findIndex((player) => player.id === playerId);
  if (index === -1) throw new Error(`unknown player: ${playerId}`);
  return index;
}

/**
 * #434 — next seat strictly after `fromIndex` that hasn't left the game,
 * walking clockwise. Distinct from {@link nextActiveSeatIndex}: dealer
 * rotation must skip a 'left' seat forever, but a 'busted'/'frozen' seat
 * (still seated, just not live THIS round) is a perfectly legal next
 * dealer — only the "gone for good" status is excluded here. Assumes at
 * least one non-'left' seat exists; callers (the below-3 end condition is
 * enforced by the server before this ever runs) guarantee that.
 */
export function nextSeatedIndex(players: readonly FlipPlayerState[], fromIndex: number): number {
  for (let step = 1; step <= players.length; step += 1) {
    const candidate = (fromIndex + step) % players.length;
    if (players[candidate]!.status !== 'left') return candidate;
  }
  return fromIndex;
}

