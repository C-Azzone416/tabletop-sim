import { randomInt } from 'node:crypto';
import { MISSION_CONFIGS, WIRE_MASTER_SET, getGameById, shuffleCards } from '@tabletop/shared';
import type { MissionConfig, WireColor } from '@tabletop/shared';
import type { DealtWire } from '../db/wires.js';

interface DeckWire {
  value: string;
  color: WireColor;
}

interface ColorWireGroupInput {
  count: number;
  candidatePoolSize?: number;
}

/**
 * Result of drawing a yellow/red color group: `dealt` are the values that
 * actually go into the deck; `candidates` is the full revealed pool (a
 * superset of `dealt` when the group specifies a partial-knowledge N-out-of-M
 * draw — see WireGroup.candidatePoolSize). Setup marks every candidate on
 * the board as *possible* even though only `dealt` is secretly in play.
 */
export interface ColorGroupDraw {
  dealt: string[];
  candidates: string[];
}

/**
 * Draw a yellow/red wire group per WireGroup's count/candidatePoolSize.
 * Values are singletons (WIRE_MASTER_SET max 11) with a decimal suffix that
 * exists only to place the tile in the rack sort — never a gameplay value.
 *
 * Exported standalone (not just used internally by buildDeck) so the
 * partial-knowledge "N out of M" draw shape can be unit-tested directly,
 * independent of a full mission deal.
 */
export function drawColorGroup(color: 'yellow' | 'red', group: ColorWireGroupInput): ColorGroupDraw {
  const { count, candidatePoolSize = count } = group;
  const { min, max, decimalSuffix } = WIRE_MASTER_SET[color];
  const poolLimit = max - min + 1;

  if (candidatePoolSize < count) {
    throw new Error(`${color} candidatePoolSize (${candidatePoolSize}) must be >= count (${count})`);
  }
  if (candidatePoolSize > poolLimit) {
    throw new Error(`${color} candidatePoolSize (${candidatePoolSize}) exceeds the master set (${poolLimit} singletons)`);
  }

  // Draw `candidatePoolSize` distinct numbers out of the master range, then
  // secretly select `count` of them as the real deal — the remainder stays
  // a revealed-but-unused candidate, exactly mirroring the physical setup:
  // reveal M, deal N, set the rest aside unseen.
  const pool: number[] = [];
  for (let n = min; n <= max; n++) pool.push(n);
  const drawnNumbers = shuffle(pool).slice(0, candidatePoolSize);
  const dealtNumbers = drawnNumbers.slice(0, count);

  const toValue = (n: number) => `${n}${decimalSuffix}`;

  // Security fix (weasel, PR #227 review): `dealtNumbers` is always the
  // PREFIX of `drawnNumbers` (the first `count` of the shuffled draw) —
  // returning `candidates` in that same order would let array position
  // leak which values are actually dealt vs. decoy (first `count` = real,
  // rest = discard) the instant a mission uses a genuine N-of-M split.
  // Shuffling `candidates` independently, AFTER `dealt` is already fixed,
  // severs that positional correlation — this is the fix itself, not a
  // read-order workaround (a missing/present ORDER BY on the read side
  // must not be what the secrecy guarantee depends on).
  const candidateValues = shuffle(drawnNumbers.map(toValue));

  return {
    dealt: dealtNumbers.map(toValue),
    candidates: candidateValues,
  };
}

/**
 * Build the full wire deck for a mission, sized to EXACTLY `capacity`
 * (total stand slots across all players this deal).
 *
 * #220 — the dealer contract: a mission's yellow/red counts are a
 * guarantee, not a maximum draw from a larger pool. Every configured
 * yellow/red tile enters play; blue is the pool that fills whatever
 * capacity is left over. This is NOT symmetric with blue on purpose —
 * blue's `values`/`copiesPerValue` describe a draw pool (sampled down to
 * fit for mission 3; dealt in full for missions 1-2 and 4-8), while a color
 * group's `count` describes a deal guarantee (dealt in full, always).
 * Building the deck at exactly `capacity` means the
 * existing per-player dealing loop deals the whole deck with nothing left
 * over — the previous bug was a shuffled deck sized larger than capacity
 * (the full 48-tile blue pool), so leftover cards — including, by chance,
 * the single yellow/red tile — never got dealt at all.
 */
export interface BuildDeckResult {
  deck: DeckWire[];
  /**
   * #215 groundwork — the full M-value candidate pool for any group with a
   * genuine partial-knowledge draw (candidatePoolSize > count). Empty for
   * every group without one (the normal case today — candidates equal
   * dealt by construction, nothing extra to advertise).
   */
  candidates: DeckWire[];
}

export function buildDeck(config: MissionConfig, capacity: number): BuildDeckResult {
  const deck: DeckWire[] = [];
  const candidates: DeckWire[] = [];

  let guaranteedCount = 0;
  for (const group of config.wireGroups) {
    if (group.color === 'blue') continue;
    const { dealt, candidates: groupCandidates } = drawColorGroup(group.color, group);
    for (const value of dealt) deck.push({ value, color: group.color });
    if (groupCandidates.length > dealt.length) {
      for (const value of groupCandidates) candidates.push({ value, color: group.color });
    }
    guaranteedCount += dealt.length;
  }

  const blueNeeded = capacity - guaranteedCount;
  if (blueNeeded < 0) {
    throw new Error(
      `Mission wireGroups guarantee ${guaranteedCount} non-blue wires but only ${capacity} stand slots are configured`
    );
  }

  const bluePool: DeckWire[] = [];
  for (const group of config.wireGroups) {
    if (group.color !== 'blue') continue;
    for (const v of group.values) {
      for (let i = 0; i < group.copiesPerValue; i++) {
        bluePool.push({ value: String(v), color: 'blue' });
      }
    }
  }
  if (blueNeeded > bluePool.length) {
    throw new Error(
      `Mission needs ${blueNeeded} blue wires to fill remaining capacity but the blue pool only has ${bluePool.length}`
    );
  }

  deck.push(...shuffle(bluePool).slice(0, blueNeeded));
  return { deck, candidates };
}

// Deals must not be predictable, so the shared shuffle gets a CSPRNG.
function shuffle<T>(items: readonly T[]): T[] {
  return shuffleCards(items, () => randomInt(2 ** 47) / 2 ** 47);
}

/**
 * #435 — the tray model, replacing eight per-mission wiresPerPlayer tables
 * with one derivation. Caroline's rule (2026-09-13): "there is a 5th tray,
 * divided as closely to even as possible; no split trays; totalWires
 * changes based on mission, not number of players."
 *
 *   trays   = max(4, playerCount)
 *   sizes   = totalWires split across those trays, as evenly as possible,
 *             larger trays first
 *   dealing = whole trays handed to players in turn, captain first
 *
 * Trays are atomic — no player ever holds a partial one — and each tray is a
 * physical stand: two per player at 2 players, two for the captain and one
 * each for the others at 3, one each at 4 and 5. Sizes may differ by one wire,
 * because missions 4-8 deal all 48 blue wires plus their configured colors
 * (#554). Handing trays out in turn keeps hands even and the captain's the
 * largest.
 */
export function computeTraySizes(totalWires: number, trayCount: number): number[] {
  const base = Math.floor(totalWires / trayCount);
  const remainder = totalWires % trayCount;
  // The first `remainder` trays get one extra wire each — already
  // descending, since every "+1" tray sorts before every plain one.
  return Array.from({ length: trayCount }, (_, i) => (i < remainder ? base + 1 : base));
}

/** Each player's stand sizes, index 0 = captain. */
export function computeStands(totalWires: number, playerCount: number): number[][] {
  const stands = Array.from({ length: playerCount }, (): number[] => []);
  computeTraySizes(totalWires, Math.max(4, playerCount))
    .forEach((size, i) => stands[i % playerCount].push(size));
  return stands;
}

/**
 * Deal wires to players for the given mission, using the tray model above
 * to derive each player's stands from `totalWires` and player count — no
 * per-mission table.
 *
 * Each stand is one ascending numeric sequence across ALL colors (#190 Phase
 * A), and stands are never merged: with every blue wire in play, one sorted
 * row would let two players work out each other's hand (#554). Yellow's .1 and
 * red's .5 suffixes put those wires in their numerical spot (4, 4.1, 4.5, 5).
 */
export interface DealWiresResult {
  wires: DealtWire[];
  /** #215 groundwork — see BuildDeckResult. Empty for every mission today. */
  candidates: DeckWire[];
}

export function dealWires(playerIds: string[], captainId: string, missionNumber: number = 1): DealWiresResult {
  const playerCount = playerIds.length;
  // #435 — bound to the registry's own ceiling rather than a hardcoded
  // number, so raising Wire Game's maxPlayers is the only place that needs
  // to change; this can't silently drift out of sync with it.
  const maxPlayers = getGameById('wire-game')!.maxPlayers;
  if (playerCount < 1 || playerCount > maxPlayers) {
    throw new Error(`Invalid player count: ${playerCount}. Must be 1-${maxPlayers}.`);
  }
  // Without this, an unseated captain would take the first tray and the
  // deal would come back short, with no error.
  if (!playerIds.includes(captainId)) throw new Error('The captain must be one of the players');

  const config = MISSION_CONFIGS[missionNumber];
  if (!config) {
    throw new Error(`Unknown mission: ${missionNumber}. Must be 1-8.`);
  }
  // The captain is dealt first, so they get the larger share of trays.
  const seats = [captainId, ...playerIds.filter(pid => pid !== captainId)];
  const sizes = computeStands(config.totalWires, playerCount);

  // The deck is sized to exactly the stand slots (#220), so this deals all of it.
  const { deck, candidates } = buildDeck(config, config.totalWires);
  const undealt = shuffle(deck);
  const wires: DealtWire[] = [];
  for (const playerId of playerIds) {
    let rackPosition = 0;
    sizes[seats.indexOf(playerId)].forEach((size, i) => {
      const tiles = undealt.splice(0, size).sort((a, b) => Number(a.value) - Number(b.value));
      for (const tile of tiles) wires.push({ ...tile, playerId, rackPosition: ++rackPosition, stand: i + 1 });
    });
  }

  return { wires, candidates };
}
