import type { Game, Wire, ServerMessage } from '@tabletop/shared';
import type { FlipGameState } from '@tabletop/game-flip';
import * as wiresDb from '../db/wires.js';
import * as tokensDb from '../db/tokens.js';
import * as candidatesDb from '../db/candidates.js';
import * as flipGamesDb from '../db/flip-games.js';
import * as playersDb from '../db/players.js';
import * as gamesDb from '../db/games.js';
import { groupRoundsByPlayer, toFlipTableView } from './flip-view.js';
import { getGameSockets, getLobbyConfig, sendToPlayer } from './connection-manager.js';
import { inRoomOrder, roomExpiry } from './room-queue.js';
import { flipDecisionId, flipTimeoutAction, executeFlipAction } from './flip-actions.js';
import { scheduleFlipTurnTimeout, cancelFlipTurnTimeout, turnDeadlineFor, clearTurnDeadline, isTimedDecision } from './flip-turn-timer.js';
import { FLIP_TURN_TIMEOUT_MS, FLIP_DEV_TURN_TIMEOUT_MS } from './message-handler.js';

// Capture the decision that expires. A delayed callback must never derive
// an automatic Freeze from the next turn, even when the same seat acts again.
function armFlipTimeout(gameId: string, state: FlipGameState, delayMs: number): void {
  const action = flipTimeoutAction(state);
  const actor = state.turnPlayerId;
  if (!action || !actor) return;
  const decisionId = flipDecisionId(state);
  const fire = roomExpiry(gameId, async () => {
    if (!isTimedDecision(gameId, decisionId)) return;
    const game = await gamesDb.getGameById(gameId);
    if (!game) {
      clearTurnDeadline(gameId);
      return;
    }
    // The transaction checks the persisted decision too. Publication
    // handles its own retries, even when no live decision remains.
    await executeFlipAction(gameId, actor, { ...action, decisionId });
    await publishGameState(gameId, game);
  }, (retryMs, retry) => {
    console.error('[flip] failed to process expired decision', { gameId });
    if (isTimedDecision(gameId, decisionId)) scheduleFlipTurnTimeout(gameId, retryMs, retry);
  });
  scheduleFlipTurnTimeout(gameId, delayMs, fire);
}

/**
 * #382 — the Flip table, rebuilt from the persisted state blob on every
 * broadcast. Nothing is held in memory, which is what makes reconnect work:
 * a client rejoining mid-round gets the exact table, including an outstanding
 * Flip 3 and any pending Freeze/Flip 3 target choice.
 *
 * Identical for every player. Flip has no hidden state (#358 — design contract
 * C1 does not apply), so there is no buildPlayerView equivalent here;
 * `localPlayerId` tells a client which seat is theirs, never what they may see.
 */
async function broadcastFlipGameState(
  gameId: string,
  game: Game,
): Promise<void> {
  const players = await playersDb.getPlayersByGameId(gameId);
  const stored = await flipGamesDb.getFlipGameState(gameId);
  const state = stored as FlipGameState | null;
  // Complete the reads before replacing the current deadline or timer.
  const scores = state ? await flipGamesDb.getFlipRoundScores(gameId) : [];

  // #394 (Contract C4) recomputed on every broadcast — but #394 REVIEW
  // (weasel/QA) is the reason for the shape below. Re-arming the setTimeout
  // CALLBACK on every broadcast is correct and necessary: it's what makes
  // the guarantee reach a client that isn't watching (a disconnected
  // player, or one who never sees this exact message). But every broadcast
  // — including a reconnect, which any seated player can trigger for free
  // and repeatedly by cycling their own WebSocket — used to also ADVANCE
  // the deadline to a fresh `now + durationMs`, which let any participant
  // indefinitely neutralise the timeout by reconnecting before it expired.
  // That is the mirror image of the silent-forfeit problem C4 exists to
  // prevent, so it is fixed here rather than after merge.
  //
  // turnDeadlineFor (flip-turn-timer.ts) is what keeps these separate: the
  // DEADLINE only advances when the turn/pending-action's own signature
  // changes (a genuinely new one), never merely because a broadcast
  // happened. The CALLBACK below is still rescheduled every time — for
  // whatever time remains until that (possibly unchanged) deadline, not
  // for a fresh full duration — which is what keeps a genuine reconnect BY
  // THE TURN PLAYER THEMSELVES correctly still running toward the original
  // ceiling (#448's C4 argument), rather than accidentally cancelling or
  // resetting their own clock.
  //
  // A turn/pending-action is "live" only during round-in-progress with a
  // turn player set; awaiting-round-start, round-over and game-over all
  // correctly compute `null` (nothing to time out) and clear both the
  // timer and the tracked deadline from the round that just ended.
  const isLiveTurn = state !== null && state.phase === 'round-in-progress' && state.turnPlayerId !== null;
  let turnDeadline: number | null = null;
  if (isLiveTurn) {
    // #394 — dev tooling gets a much longer duration, never an exemption
    // (Caroline's ruling): the DevPanel seat-switcher workflow depends on
    // this read, not on the timeout being a no-op. One extra read per
    // broadcast, same tradeoff #396 already made for round history.
    const createdVia = await gamesDb.getGameCreatedVia(gameId);
    const durationMs = createdVia === 'dev_seed' ? FLIP_DEV_TURN_TIMEOUT_MS : FLIP_TURN_TIMEOUT_MS;
    turnDeadline = turnDeadlineFor(gameId, flipDecisionId(state), durationMs);
    armFlipTimeout(gameId, state, Math.max(0, turnDeadline - Date.now()));
  } else {
    cancelFlipTurnTimeout(gameId);
    clearTurnDeadline(gameId);
  }

  // #406 — a Flip room in the lobby has no table yet, and that is NORMAL under
  // the ruled awaiting-round-start flow: no Flip state exists until the dealer
  // starts the first round. This used to `return` here, sending the client
  // nothing at all, so every real host landed on a permanently blank lobby.
  //
  // The original reasoning — "the client keeps whatever it last had rather
  // than crashing on a half-built view" — was written for a half-built table
  // mid-round, and is simply false on a FRESH socket: a reconnecting client
  // has no last-had to keep. `/play/host` opens exactly such a socket.
  //
  // So suppress the TABLE, not the message: the room and player state still go
  // out, which is all the lobby needs to render. `flip: null` is a first-class
  // "no table yet", never a malformed one.
  //
  // #396 — round history comes from flip_round_scores, not the state blob: a
  // completed round's score is an immutable fact, and the blob holds only the
  // current round plus cumulative totals. One extra read per broadcast, which
  // is what keeps the scoreboard correct across a reconnect. Skipped entirely
  // when there is no table, since there can be no history either.
  const flip = state
    ? {
        ...toFlipTableView(state, groupRoundsByPlayer(scores), turnDeadline),
        decisionId: flipDecisionId(state),
      }
    : null;
  // #329 (#505 QA finding) — a browser's SECOND connection (#454's
  // architecture) is treated as a reconnect and gets game_state, never
  // joined_game; omitting this here left a non-captain's actually-rendered
  // client with no way to ever receive the captain's live pick.
  const lobbyConfig = getLobbyConfig(gameId);
  const gameSockets = getGameSockets(gameId);

  for (const [playerId] of gameSockets) {
    const message: ServerMessage = {
      type: 'game_state',
      game,
      players,
      localPlayerId: playerId,
      flip,
      lobbyConfig,
    };
    sendToPlayer(gameId, playerId, message);
  }
}

/**
 * Build a player-specific view of the game state.
 * CRITICAL: Redacts wire values for OTHER players' hidden wires.
 * Each player can see their own wire values but not other players' hidden values.
 * This is the hidden information security boundary.
 */
export function buildPlayerView(wires: Wire[], requestingPlayerId: string): Wire[] {
  return wires.map(wire => {
    if (wire.playerId !== requestingPlayerId && wire.status === 'hidden') {
      // #187: color is redacted alongside value — on red-wire missions the
      // color map alone is mission-deciding information.
      return { ...wire, value: null, color: null };
    }
    return wire;
  });
}

// Standalone broadcasts must wait for any active command to finish.
export function broadcastGameState(gameId: string, game: Game): Promise<void> {
  return inRoomOrder(gameId, () => publishGameState(gameId, game));
}

// A failed projection happens AFTER commit. Retry the reads only, even for
// a closed round or departed seat. One fresh snapshot supersedes all pending
// refreshes for this room. Never retain a previous game's snapshot for retry.
const refreshes = new Map<string, ReturnType<typeof setTimeout>>();

function cancelRefresh(gameId: string): void {
  clearTimeout(refreshes.get(gameId));
  refreshes.delete(gameId);
}

export function clearRoomTimers(gameId: string): void {
  cancelRefresh(gameId);
  cancelFlipTurnTimeout(gameId);
  clearTurnDeadline(gameId);
}

// Call inside the room queue. Omit the game to reload it after a mutation.
export async function publishGameState(gameId: string, game?: Game, delay = 1_000): Promise<void> {
  try {
    const current = game ?? await gamesDb.getGameById(gameId);
    if (!current) return clearRoomTimers(gameId);
    await projectGameState(gameId, current);
    cancelRefresh(gameId);
  } catch {
    if (refreshes.has(gameId)) return;
    console.error('[ws] retrying room update', { gameId });
    const timer = setTimeout(() => {
      void inRoomOrder(gameId, async () => {
        if (refreshes.get(gameId) !== timer) return;
        refreshes.delete(gameId);
        await publishGameState(gameId, undefined, Math.min(delay * 2, 30_000));
      });
    }, delay);
    refreshes.set(gameId, timer);
  }
}

async function projectGameState(gameId: string, game: Game): Promise<void> {
  // #382 — branch BEFORE any wire-game DB call. This used to run
  // getWiresByGameId unconditionally, so a Flip game received a state message
  // full of wire-shaped emptiness and the client sat on the lobby screen
  // forever. Returning early is also what guarantees no wiresDb/tokensDb/
  // candidatesDb query is issued on a Flip path at all.
  if (game.gameType === 'flip') {
    await broadcastFlipGameState(gameId, game);
    return;
  }

  const players = await playersDb.getPlayersByGameId(gameId);
  const wires = await wiresDb.getWiresByGameId(gameId);
  const infoTokens = await tokensDb.getInfoTokensByGameId(gameId);
  const validationTokens = await tokensDb.getValidationTokensByGameId(gameId);
  // #215 groundwork — broadcast identically to every player, no redaction
  // (a candidate has no owner to redact against). Empty for every mission
  // today; no config uses N-of-M yet.
  const candidates = await candidatesDb.getWireCandidatesByGameId(gameId);
  // #329 (#505 QA finding) — same fix as broadcastFlipGameState above, same
  // reason: this is what a browser's second (reconnect) connection actually
  // receives.
  const lobbyConfig = getLobbyConfig(gameId);

  const gameSockets = getGameSockets(gameId);

  for (const [playerId] of gameSockets) {
    const playerWires = buildPlayerView(wires, playerId);
    const message: ServerMessage = {
      type: 'game_state',
      game,
      players,
      wires: playerWires,
      infoTokens,
      validationTokens,
      localPlayerId: playerId,
      candidates,
      lobbyConfig,
    };
    sendToPlayer(gameId, playerId, message);
  }
}
