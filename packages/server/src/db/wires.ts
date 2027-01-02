import { sql } from './client.js';
import type { Wire, WireColor, WireStatus } from '@tabletop/shared';

export interface DealtWire {
  playerId: string;
  value: string;
  color: WireColor;
  rackPosition: number;
  stand: number;
}

// One statement for the whole deal: a mission is 16-50 wires, and a round
// trip for each is what made starting one slow.
export async function createWires(gameId: string, dealt: readonly DealtWire[]): Promise<Wire[]> {
  const rows = await sql`
    INSERT INTO wires (game_id, player_id, value, color, rack_position, stand)
    SELECT ${gameId}::uuid, d."playerId", d.value, d.color, d."rackPosition", d.stand
    FROM jsonb_to_recordset(${JSON.stringify(dealt)}::jsonb)
      AS d("playerId" uuid, value text, color text, "rackPosition" integer, stand integer)
    RETURNING *
  `;
  return rows.map(mapWire);
}

export async function getWiresByGameId(gameId: string): Promise<Wire[]> {
  const rows = await sql`
    SELECT * FROM wires WHERE game_id = ${gameId} ORDER BY player_id, rack_position
  `;
  return rows.map(mapWire);
}

export async function getWiresByPlayerId(playerId: string): Promise<Wire[]> {
  const rows = await sql`
    SELECT * FROM wires WHERE player_id = ${playerId} ORDER BY rack_position
  `;
  return rows.map(mapWire);
}

export async function getWireById(id: string): Promise<Wire | null> {
  const rows = await sql`SELECT * FROM wires WHERE id = ${id}`;
  return rows[0] ? mapWire(rows[0]) : null;
}

export async function updateWireStatus(id: string, status: WireStatus): Promise<Wire> {
  const rows = await sql`
    UPDATE wires SET status = ${status} WHERE id = ${id} RETURNING *
  `;
  return mapWire(rows[0]);
}

export async function updateWirePlayer(id: string, playerId: string, rackPosition: number, stand: number): Promise<Wire> {
  const rows = await sql`
    UPDATE wires SET player_id = ${playerId}, rack_position = ${rackPosition}, stand = ${stand} WHERE id = ${id} RETURNING *
  `;
  return mapWire(rows[0]);
}

export async function getWiresByValueAndGame(gameId: string, value: string): Promise<Wire[]> {
  const rows = await sql`
    SELECT * FROM wires WHERE game_id = ${gameId} AND value = ${value}
  `;
  return rows.map(mapWire);
}

export async function getWiresByValueColorAndGame(gameId: string, value: string, color: WireColor): Promise<Wire[]> {
  const rows = await sql`
    SELECT * FROM wires WHERE game_id = ${gameId} AND value = ${value} AND color = ${color}
  `;
  return rows.map(mapWire);
}

// #157 — clears the prior mission's wires when the same game row starts its
// next mission. info_tokens cascade automatically (ON DELETE CASCADE on
// wire_id); any turn still pointing at a wire keeps its row and loses the
// reference (ON DELETE SET NULL, #520).
export async function deleteByGameId(gameId: string): Promise<void> {
  await sql`DELETE FROM wires WHERE game_id = ${gameId}`;
}

export async function revealRedWires(gameId: string): Promise<Wire[]> {
  const rows = await sql`
    UPDATE wires SET status = 'revealed'
    WHERE game_id = ${gameId} AND color = 'red' AND status = 'hidden'
    RETURNING *
  `;
  return rows.map(mapWire);
}

// #190 Phase B — yellow solo-cut's color-scoped all-remaining-yellow legality
// check needs every hidden yellow wire in the game, not just one player's.
export async function getWiresByColorAndGame(gameId: string, color: WireColor): Promise<Wire[]> {
  const rows = await sql`
    SELECT * FROM wires WHERE game_id = ${gameId} AND color = ${color}
  `;
  return rows.map(mapWire);
}

// #190 Phase B — turn-start all-red-hand auto-reveal, scoped to one player
// (unlike revealRedWires above, which is game-wide for the reveal_reds
// action). Marks revealed, not cut — no life lost, not a player action.
export async function revealRedWiresForPlayer(gameId: string, playerId: string): Promise<Wire[]> {
  const rows = await sql`
    UPDATE wires SET status = 'revealed'
    WHERE game_id = ${gameId} AND player_id = ${playerId} AND color = 'red' AND status = 'hidden'
    RETURNING *
  `;
  return rows.map(mapWire);
}

function mapWire(row: Record<string, unknown>): Wire {
  return {
    id: row.id as string,
    gameId: row.game_id as string,
    playerId: row.player_id as string,
    value: row.value as string | null,
    color: row.color as WireColor,
    rackPosition: row.rack_position as number,
    stand: row.stand as number,
    status: row.status as WireStatus,
  };
}
