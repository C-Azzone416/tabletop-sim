import { sql } from './client.js';
import type { Player } from '@tabletop/shared';

export async function createPlayer(gameId: string, name: string, seatOrder: number, profileId?: string): Promise<Player> {
  const rows = await sql`
    INSERT INTO players (game_id, name, seat_order, profile_id)
    VALUES (${gameId}, ${name}, ${seatOrder}, ${profileId ?? null})
    RETURNING *
  `;
  return mapPlayer(rows[0]);
}

export async function getActivePlayerByProfileId(profileId: string): Promise<Player | null> {
  // #157 fallout (QA-caught): 'won'/'lost' must stay reconnectable — the
  // continue-playing overlay lives in that exact state, and the same-
  // game-row transition means a captain/player reloading, opening a second
  // tab, or reconnecting mid-overlay is still "in" this game, not a stale
  // finished one. Excluding them broke the WS /ws upgrade handler's
  // rejoin lookup for every connection made after the game ended.
  const rows = await sql`
    SELECT p.* FROM players p
    JOIN games g ON g.id = p.game_id
    WHERE p.profile_id = ${profileId}
      AND g.status IN ('waiting', 'setup', 'active', 'won', 'lost')
    ORDER BY p.joined_at DESC
    LIMIT 1
  `;
  return rows[0] ? mapPlayer(rows[0]) : null;
}

/** This profile's seat in one particular room, or null. */
export async function getSeatByProfileAndJoinCode(profileId: string, joinCode: string): Promise<Player | null> {
  const rows = await sql`
    SELECT p.* FROM players p
    JOIN games g ON g.id = p.game_id
    WHERE p.profile_id = ${profileId} AND g.join_code = ${joinCode}
    LIMIT 1
  `;
  return rows[0] ? mapPlayer(rows[0]) : null;
}

// #170 — profile ids of every seated player, for mission-outcome recording
// at game over. Kept out of the Player type / game_state broadcasts on
// purpose: profileId is the WS auth handle, so exposing other players' ids
// to clients would be an impersonation vector.
export async function getPlayerProfileIdsByGameId(gameId: string): Promise<string[]> {
  const rows = await sql`
    SELECT profile_id FROM players WHERE game_id = ${gameId} AND profile_id IS NOT NULL
  `;
  return rows.map(row => row.profile_id as string);
}

// #179 — the captain's profileId gates the mission-unlock check; kept as a
// targeted lookup rather than exposing profileId on Player (see
// getPlayerProfileIdsByGameId above — same impersonation-vector concern).
export async function getPlayerProfileId(playerId: string): Promise<string | null> {
  const rows = await sql`SELECT profile_id FROM players WHERE id = ${playerId}`;
  return (rows[0]?.profile_id as string | null) ?? null;
}

export async function getPlayersByGameId(gameId: string): Promise<Player[]> {
  const rows = await sql`
    SELECT * FROM players WHERE game_id = ${gameId} ORDER BY seat_order
  `;
  return rows.map(mapPlayer);
}

export async function getPlayerById(id: string): Promise<Player | null> {
  const rows = await sql`SELECT * FROM players WHERE id = ${id}`;
  return rows[0] ? mapPlayer(rows[0]) : null;
}

// #431 — a non-host leaving (or disconnecting). The host case never reaches
// this: leaveGame deletes the whole room instead, see game-engine.ts.
export async function deletePlayer(id: string): Promise<void> {
  await sql`DELETE FROM players WHERE id = ${id}`;
}

// #431 — joinGame assigns a new seat as existingPlayers.length, so a gap
// left by a departed player would hand the next joiner a seat_order that
// collides with whoever already holds it. Re-densify to 0..n-1 in existing
// order after every departure. The captain is always seat 0 and is never
// removed by this path (host leaving closes the room), so this never moves
// captaincy — only backfills the gap left by whoever left.
export async function renumberSeats(gameId: string): Promise<void> {
  const rows = await sql`
    SELECT id FROM players WHERE game_id = ${gameId} ORDER BY seat_order ASC
  `;
  for (let i = 0; i < rows.length; i++) {
    await sql`UPDATE players SET seat_order = ${i} WHERE id = ${rows[i].id}`;
  }
}

export async function markDoubleDetectorUsed(id: string): Promise<Player> {
  const rows = await sql`
    UPDATE players SET double_detector_used = TRUE WHERE id = ${id} RETURNING *
  `;
  return mapPlayer(rows[0]);
}

export async function markPlayerReady(id: string): Promise<Player> {
  const rows = await sql`
    UPDATE players SET ready = TRUE WHERE id = ${id} RETURNING *
  `;
  return mapPlayer(rows[0]);
}

// #157 — double detector is a once-per-mission ability; the same game row
// carrying into its next mission needs every seated player's usage cleared.
export async function resetDoubleDetectorForGame(gameId: string): Promise<void> {
  await sql`UPDATE players SET double_detector_used = FALSE WHERE game_id = ${gameId}`;
}

// #432 — a non-host mid-game leave in Wire Game returns the room to a
// genuine 'waiting' state (game-engine.ts's endWireGameToLobby), which
// means every remaining player needs to press Ready again before the host
// can restart — carrying over a stale `ready`/`setup_done` from the
// abandoned mission would let Start fire before anyone actually confirmed
// they're at the fresh lobby.
export async function resetReadyAndSetupForGame(gameId: string): Promise<void> {
  await sql`UPDATE players SET ready = FALSE, setup_done = FALSE WHERE game_id = ${gameId}`;
}

function mapPlayer(row: Record<string, unknown>): Player {
  return {
    id: row.id as string,
    gameId: row.game_id as string,
    name: row.name as string,
    seatOrder: row.seat_order as number,
    doubleDetectorUsed: row.double_detector_used as boolean,
    ready: (row.ready as boolean) ?? false,
    setupDone: (row.setup_done as boolean) ?? false,
    joinedAt: row.joined_at as string,
  };
}
