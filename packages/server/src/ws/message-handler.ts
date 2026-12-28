import type { WebSocket } from 'ws';
import type { ClientMessage, Game, GameId, LobbyConfigValue, ServerMessage, Turn, Wire } from '@tabletop/shared';
import { DEV_SEAT_SWITCH_CLOSE_CODE, isAvailableGameId, SOCKET_CLOSE } from '@tabletop/shared';
import * as engine from '../engine/game-engine.js';
import * as gamesDb from '../db/games.js';
import { sendFrame } from './socket-send.js';
import * as connManager from './connection-manager.js';
import type { AuthenticatedUser } from './auth.js';
import { mayStillAct, reconnectKey } from '../auth/session-proof.js';
import { inRoomOrder, roomExpiry } from './room-queue.js';
import { clearRoomTimers, publishGameState, buildPlayerView } from './state-broadcaster.js';
import { executeFlipAction, type FlipActionKind } from './flip-actions.js';

type ActionLogger = { info: (data: object, msg?: string) => void; debug: (data: object, msg?: string) => void };
type ActionResult = 'success' | 'fail' | 'explosion' | 'won';

function getAuthenticatedUser(socket: WebSocket) {
  const user = connManager.getAuthenticatedUser(socket);
  if (!user) throw new Error('Not authenticated');
  return user;
}

const MAX_NAME_LENGTH = 20;

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.length > 0;
}

function isValidName(val: unknown): val is string {
  return isNonEmptyString(val) && val.length <= MAX_NAME_LENGTH;
}

function validateMessage(parsed: unknown): ClientMessage | null {
  if (typeof parsed !== 'object' || parsed === null || !('type' in parsed)) return null;
  const msg = parsed as Record<string, unknown>;
  const decisionId = typeof msg.type === 'string' && msg.type.startsWith('flip_') ? msg.decisionId : undefined;
  if (decisionId !== undefined && (!isNonEmptyString(decisionId) || decisionId.length > 256)) return null;
  const decision = decisionId === undefined ? {} : { decisionId };

  switch (msg.type) {
    case 'create_game':
      // Shape check only — a syntactically-fine but unregistered/unavailable
      // gameType, or a maxPlayers outside that game's registry bounds, is
      // rejected by engine.createGame's registry lookup (#437), the actual
      // security gate (never trust the client with a DB-bound value).
      if (!isValidName(msg.playerName) || !isNonEmptyString(msg.gameType)) return null;
      if (typeof msg.maxPlayers !== 'number' || !Number.isInteger(msg.maxPlayers) || msg.maxPlayers < 1) return null;
      return { type: 'create_game', playerName: msg.playerName, gameType: msg.gameType as GameId, maxPlayers: msg.maxPlayers };
    case 'join_game':
      if (!isNonEmptyString(msg.joinCode) || !isValidName(msg.playerName)) return null;
      return { type: 'join_game', joinCode: msg.joinCode, playerName: msg.playerName };
    case 'start_game': {
      const mission = msg.mission;
      if (mission !== undefined) {
        if (typeof mission !== 'number' || !Number.isInteger(mission) || mission < 1 || mission > 8) return null;
      }
      return { type: 'start_game', mission: mission ?? 1 };
    }
    case 'place_info_token':
      if (!isNonEmptyString(msg.wireId)) return null;
      return { type: 'place_info_token', wireId: msg.wireId };
    case 'propose_dual_cut':
      if (!isNonEmptyString(msg.targetWireId) || !isNonEmptyString(msg.guessedValue)) return null;
      return { type: 'propose_dual_cut', targetWireId: msg.targetWireId, guessedValue: msg.guessedValue };
    case 'respond_dual_cut':
      if (typeof msg.accepted !== 'boolean') return null;
      return { type: 'respond_dual_cut', accepted: msg.accepted };
    case 'complete_dual_cut':
      if (!isNonEmptyString(msg.ownWireId)) return null;
      return { type: 'complete_dual_cut', ownWireId: msg.ownWireId };
    case 'solo_cut':
      if (!isNonEmptyString(msg.wireValue)) return null;
      return { type: 'solo_cut', wireValue: msg.wireValue };
    case 'double_detector':
      if (!isNonEmptyString(msg.targetWireId) || !isNonEmptyString(msg.targetWireId2)) return null;
      return { type: 'double_detector', targetWireId: msg.targetWireId, targetWireId2: msg.targetWireId2 };
    case 'reveal_reds':
      return { type: 'reveal_reds' };
    case 'player_ready':
      return { type: 'player_ready' };
    case 'next_mission': {
      const mission = msg.mission;
      if (typeof mission !== 'number' || !Number.isInteger(mission) || mission < 1 || mission > 8) return null;
      return { type: 'next_mission', mission };
    }
    // #387 — Flip actions. Shape check only: whether this player may take the
    // action, and whether the target is legal, are decided server-side in
    // flip-actions.ts against the engine. Note there is no acting-player field
    // to validate — the actor comes from the socket binding.
    case 'flip_start_round':
      return { type: 'flip_start_round', ...decision };
    case 'flip_hit':
      return { type: 'flip_hit', ...decision };
    case 'flip_freeze':
      return { type: 'flip_freeze', ...decision };
    case 'flip_choose_freeze_target':
      if (!isNonEmptyString(msg.targetPlayerId)) return null;
      return { type: 'flip_choose_freeze_target', targetPlayerId: msg.targetPlayerId, ...decision };
    case 'flip_choose_flip3_target':
      if (!isNonEmptyString(msg.targetPlayerId)) return null;
      return { type: 'flip_choose_flip3_target', targetPlayerId: msg.targetPlayerId, ...decision };
    case 'leave_game':
      return { type: 'leave_game' };
    case 'update_player_count':
      // Shape check only — whether the requester is the host, whether the
      // room is still in the lobby, whether it's locked, and whether the
      // value is within the game's registry bounds/current occupancy are
      // all engine.updatePlayerCount's job (#438), the same split #437 uses
      // for create_game's own maxPlayers.
      if (typeof msg.maxPlayers !== 'number' || !Number.isInteger(msg.maxPlayers) || msg.maxPlayers < 1) return null;
      return { type: 'update_player_count', maxPlayers: msg.maxPlayers };
    case 'update_lobby_config':
      // Shape check only, and a loose one — the platform never interprets
      // this value (see LobbyConfigValue's own doc comment), so this just
      // rules out something that plainly could not be one: a string, an
      // array, null. Everything else (who may send it, when) is
      // handleUpdateLobbyConfig/the engine's job, the same split
      // update_player_count uses.
      if (
        typeof msg.config !== 'number' &&
        (typeof msg.config !== 'object' || msg.config === null || Array.isArray(msg.config))
      ) {
        return null;
      }
      return { type: 'update_lobby_config', config: msg.config as LobbyConfigValue };
    default:
      return null;
  }
}

const DB_TIMEOUT_MS = 10_000;

// A Promise race cannot cancel a write. Only use it for lookups. Room
// mutations await the database's own timeout and rollback before yielding.
export async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`DB timeout: ${label}`)), DB_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Older clients have no decision ID. Coalesce identical clicks only while
// one is outstanding. A subsequent intentional Hit is a separate decision.
const pendingClicks = new Set<string>();
const entering = new WeakSet<WebSocket>();

export async function handleMessage(socket: WebSocket, raw: string, log?: ActionLogger): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    sendError(socket, 'Invalid JSON');
    return;
  }

  const msg = validateMessage(parsed);
  if (!msg) {
    sendError(socket, 'Invalid message format');
    return;
  }

  const priorInfo = connManager.getConnectionInfo(socket);
  const user = connManager.getAuthenticatedUser(socket);
  const run = () => dispatch(socket, msg, priorInfo, user, log);
  if (msg.type === 'join_game' || msg.type === 'create_game') {
    if (entering.has(socket)) return;
    entering.add(socket);
    try {
      await run();
    } finally {
      entering.delete(socket);
    }
    return;
  }
  if (!priorInfo) return run();

  const legacyFlip = msg.type.startsWith('flip_') && !('decisionId' in msg);
  if (!legacyFlip && msg.type !== 'reveal_reds') return inRoomOrder(priorInfo.gameId, run);
  const click = JSON.stringify([priorInfo.gameId, priorInfo.playerId, msg]);
  if (pendingClicks.has(click)) return;
  pendingClicks.add(click);
  try {
    await inRoomOrder(priorInfo.gameId, run);
  } finally {
    pendingClicks.delete(click);
  }
}

async function dispatch(
  socket: WebSocket,
  msg: ClientMessage,
  priorInfo: ReturnType<typeof connManager.getConnectionInfo>,
  user: AuthenticatedUser | undefined,
  log?: ActionLogger,
): Promise<void> {
  if (priorInfo && connManager.getConnectionInfo(socket) !== priorInfo) {
    // Navigating away can close the socket while its explicit leave waits.
    // Honor that leave only during this socket's own unreclaimed grace period.
    if (msg.type !== 'leave_game' || !connManager.hasPendingLeave(priorInfo.playerId, socket)
      || connManager.getPlayerSocket(priorInfo.gameId, priorInfo.playerId)) return;
  }
  // Checked when the command runs, not when it arrived: it may have waited.
  if (!maySend(socket, user, msg.type)) return;
  if (user?.devSeat && (msg.type === 'create_game' || msg.type === 'join_game')) {
    sendError(socket, 'Not available for a dev seat');
    return;
  }
  let actionResult: ActionResult = 'success';

  try {
    switch (msg.type) {
      case 'create_game':
        await handleCreateGame(socket, msg.playerName, msg.gameType, msg.maxPlayers);
        break;
      case 'join_game':
        await handleJoinGame(socket, msg.joinCode, msg.playerName);
        break;
      case 'start_game':
        await handleStartGame(socket, msg.mission ?? 1);
        break;
      case 'place_info_token':
        await handlePlaceInfoToken(socket, msg.wireId);
        break;
      case 'propose_dual_cut':
        await handleProposeDualCut(socket, msg.targetWireId, msg.guessedValue);
        break;
      case 'respond_dual_cut':
        actionResult = await handleRespondDualCut(socket, msg.accepted);
        break;
      case 'complete_dual_cut':
        actionResult = await handleCompleteDualCut(socket, msg.ownWireId);
        break;
      case 'solo_cut':
        actionResult = await handleSoloCut(socket, msg.wireValue);
        break;
      case 'double_detector':
        await handleDoubleDetector(socket, msg.targetWireId, msg.targetWireId2);
        break;
      case 'reveal_reds':
        await handleRevealReds(socket);
        break;
      case 'player_ready':
        await handlePlayerReady(socket);
        break;
      case 'next_mission':
        await handleNextMission(socket, msg.mission);
        break;
      case 'flip_start_round':
        await handleFlipAction(socket, { kind: 'start-round' }, msg.decisionId);
        break;
      case 'flip_hit':
        await handleFlipAction(socket, { kind: 'hit' }, msg.decisionId);
        break;
      case 'flip_freeze':
        await handleFlipAction(socket, { kind: 'freeze' }, msg.decisionId);
        break;
      case 'flip_choose_freeze_target':
        await handleFlipAction(socket, { kind: 'choose-freeze-target', targetPlayerId: msg.targetPlayerId }, msg.decisionId);
        break;
      case 'flip_choose_flip3_target':
        await handleFlipAction(socket, { kind: 'choose-flip3-target', targetPlayerId: msg.targetPlayerId }, msg.decisionId);
        break;
      case 'leave_game':
        if (!priorInfo) throw new Error('Not connected to a game');
        await performLeave(priorInfo.gameId, priorInfo.playerId, socket);
        break;
      case 'update_player_count':
        await handleUpdatePlayerCount(socket, msg.maxPlayers);
        break;
      case 'update_lobby_config':
        await handleUpdateLobbyConfig(socket, msg.config);
        break;
      default:
        sendError(socket, 'Unknown message type');
    }
  } catch (err) {
    actionResult = 'fail';
    console.error('[ws] handleMessage error:', err);
    const message = err instanceof Error ? err.message : 'Unknown error';
    const safeMessages = [
      'Game not found', 'Game already started', 'Game is full',
      'Not connected to a game', 'Only the captain can start the game',
      'Need at least 2 players', 'Not all players are ready', 'Invalid mission', 'Wire not found', 'Not your turn',
      'Cannot cut your own wire with duo cut', 'Wire already cut or revealed',
      'Wire does not belong to this game', 'Double detector already used',
      'Double detector can only target your own wires', 'Target wires must be hidden',
      'Game is not active', 'Not authenticated', 'Player not found',
      'Reveal reds not available in this mission',
      'Game is not in setup phase', 'Can only place info token on your own wire', 'Info token already placed',
      'Opening info token must be placed on a blue wire',
      'Game is not in waiting phase', 'Mission is locked', 'Unknown game type', 'Invalid player count',
      // #329 — lobby config replication.
      'Only the captain can change the game config', 'Game config can only change in the lobby',
      // #387 — Flip. Every one of these is a rejection the player caused and
      // can act on, so it is safe (and useful) to name; anything else from the
      // Flip path still falls through to the generic 'Internal error' below,
      // which is what keeps engine invariant messages off the wire.
      // 'Not your turn' is already listed above and covers Flip too.
      'No round is in progress', 'Resolve the pending action card first',
      'No action card is awaiting a target',
      'Only the player who flipped the card may choose its target',
      'A Freeze target is awaited', 'A Flip 3 target is awaited',
      'That player is not a legal target', 'Not a Flip game',
      // The roster may change between the host clicking Start and validation.
      'Need at least 3 players', 'Flip seats at most 5 players',
      'This game has no Flip state',
      'a round cannot be started right now', 'only the dealer can start the round',
      'Dual cut already pending', 'Cannot target your own wire with dual cut',
      'No pending dual cut', 'Not your wire to respond to',
      'Not your turn to complete dual cut', 'Target wire is not revealed',
      'Must reveal a wire with the same number', 'Must reveal a yellow wire',
      'Wire does not belong to you',
      'Must hold a matching wire to propose this guess', 'Must hold a yellow wire to propose this guess',
      'You must hold all remaining uncut wires of that number to solo cut it',
      'Game is not in a won or lost state', 'Only the captain can start the next mission',
      // #438 — host-only lobby resize. Every rejection here is something the
      // host caused and can act on (pick a valid host, wait for the lobby,
      // wait for someone to unready, pick a value in bounds, or ask someone
      // to leave), so it's safe to name.
      'Only the host can change the player count', 'Player count can only change in the lobby',
      'Player count is locked once everyone is ready',
      'Cannot lower below the players already in the lobby',
    ];
    sendError(socket, safeMessages.includes(message) ? message : 'Internal error');
  } finally {
    const postInfo = connManager.getConnectionInfo(socket);
    const info = priorInfo ?? postInfo;
    // #82 — gameId/playerId at info so a session is findable without turning
    // on debug logging; the action outcome itself is diagnostic detail and
    // stays at debug, since there's no LOG_LEVEL toggle short of a deploy
    // and every message on every game would otherwise log at the default level.
    log?.info({ gameId: info?.gameId, playerId: info?.playerId, action: msg.type });
    log?.debug({ gameId: info?.gameId, playerId: info?.playerId, action: msg.type, result: actionResult });
  }
}

function isClosing(socket: WebSocket): boolean {
  return socket.readyState === 2 || socket.readyState === 3;
}

// A departing page may close its socket before an explicit leave runs, so only
// a leave is honoured from a closing one. Nothing is honoured once the session
// has ended or the invitation changed.
function maySend(socket: WebSocket, user: AuthenticatedUser | undefined, type: ClientMessage['type']): boolean {
  if (user && !mayStillAct(user)) {
    if (!isClosing(socket)) socket.close(SOCKET_CLOSE.unauthenticated, 'Session ended');
    return false;
  }
  return type === 'leave_game' || !isClosing(socket);
}

async function handleCreateGame(socket: WebSocket, _playerName: string, gameType: GameId, maxPlayers: number): Promise<void> {
  // The application-level gate: a client-controlled value is about to reach
  // a DB column, and the #324 CHECK constraint is only the backstop, not
  // the primary defense. Reject anything not in the registry as available
  // (covers both truly unknown ids and known-but-not-yet-playable ones,
  // e.g. spades) before any room is created.
  if (!isAvailableGameId(gameType)) throw new Error('Unknown game type');

  const user = getAuthenticatedUser(socket);
  // #437 — maxPlayers's own bounds check (against gameType's registry entry)
  // lives inside engine.createGame, the one place both this handler and the
  // dev seed go through.
  const { game, player } = await engine.createGame(user.name, gameType, maxPlayers, user.profileId);
  connManager.registerConnection(socket, player.id, game.id);

  // #329 — no config has been set yet; the captain's own client sends the
  // first update_lobby_config shortly after this, once its panel resolves
  // a default. Never anything other than null here — nothing has run yet
  // that could have set one for a room that didn't exist a moment ago.
  const response: ServerMessage = { type: 'game_created', game, player, lobbyConfig: null };
  sendFrame(socket, JSON.stringify(response));
}

/**
 * #387 — every Flip action takes this one path.
 *
 * The acting player is `info.playerId`: the id bound to this socket at
 * authentication, never anything the message carried. Authorization proper
 * (turn ownership, flipper ownership, target legality against the engine)
 * lives in flip-actions.ts so it can be audited and tested in one place.
 *
 * There is no bespoke reply. Every seat learns the outcome from the #382
 * `game_state` broadcast, which is also what makes another player's Freeze or
 * Flip 3 target choice visible to the whole table.
 */
async function handleFlipAction(socket: WebSocket, action: FlipActionKind, decisionId?: string): Promise<void> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  const game = await withTimeout(gamesDb.getGameById(info.gameId), 'getGameById');
  if (!game) throw new Error('Game not found');
  // Guards against a Flip action being replayed at a wire-game room, which
  // would otherwise reach the engine with no Flip state and fail obscurely.
  if (game.gameType !== 'flip') throw new Error('Not a Flip game');

  await executeFlipAction(info.gameId, info.playerId, decisionId ? { ...action, decisionId } : action);

  await publishGameState(info.gameId, game);
}

async function handleJoinGame(socket: WebSocket, joinCode: string, _playerName: string): Promise<void> {
  getAuthenticatedUser(socket);
  const target = await withTimeout(gamesDb.getGameByJoinCode(joinCode), 'getGameByJoinCode');
  if (!target) throw new Error('Game not found');
  return inRoomOrder(target.id, () => joinRoom(socket, joinCode));
}

async function joinRoom(socket: WebSocket, joinCode: string): Promise<void> {
  const user = getAuthenticatedUser(socket);
  // Waited in a second room's queue since the first check.
  if (!maySend(socket, user, 'join_game')) return;
  const { game, player, players } = await engine.joinGame(joinCode, user.name, user.profileId);
  connManager.registerConnection(socket, player.id, game.id);

  // #329 — carries whatever the captain has already picked, so a late
  // joiner sees the live selection immediately rather than waiting for
  // the captain's next change to broadcast one.
  const response: ServerMessage = {
    type: 'joined_game',
    game,
    player,
    players,
    lobbyConfig: connManager.getLobbyConfig(game.id),
  };
  sendFrame(socket, JSON.stringify(response));

  // Notify others
  const notification: ServerMessage = { type: 'player_joined', player };
  connManager.broadcastToGame(game.id, notification, player.id);

  // #445 — broadcastGameState queries the roster fresh itself now, rather
  // than trusting this `players` snapshot (which is only ever correct for
  // the ack above, not for a broadcast racing another join/leave).
  await publishGameState(game.id, game);
}

async function handleStartGame(socket: WebSocket, mission: number): Promise<void> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  // #402 — branch before engine.startGame, which is wire-game shaped end to
  // end. Running it for a Flip room dealt 24 wire tiles into it, landed on
  // `setup`, and created no Flip state at all, so the broadcaster had nothing
  // to send and the client sat on the lobby forever.
  const existing = await withTimeout(gamesDb.getGameById(info.gameId), 'getGameById');
  if (existing?.gameType === 'flip') {
    const { game } = await engine.startFlipRoom(info.gameId, info.playerId);
    // #329 — the lobby config preview stops being relevant the moment the
    // room leaves 'waiting'; the mission/config that actually mattered was
    // already committed into the start itself.
    connManager.clearLobbyConfig(info.gameId);
    // Flip has no per-player view, so the ordinary broadcast is the whole
    // story — no `game_started` snowflake needed. The table arrives at
    // awaiting-round-start with the dealer's Start Round button live.
    await publishGameState(info.gameId, game);
    return;
  }

  const { game, players, wires, candidates } = await engine.startGame(info.gameId, info.playerId, mission);
  connManager.clearLobbyConfig(info.gameId);

  // Send game_started with per-player wire views
  const gameSockets = connManager.getGameSockets(info.gameId);
  for (const [playerId, playerSocket] of gameSockets) {
    const playerWires = buildPlayerView(wires, playerId);
    const response: ServerMessage = { type: 'game_started', game, players, wires: playerWires, candidates };
    sendFrame(playerSocket, JSON.stringify(response));
  }
}

async function handleNextMission(socket: WebSocket, mission: number): Promise<void> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  const { game } = await engine.executeNextMission(info.gameId, info.playerId, mission);

  // game_state, same as every other turn action — not the game_started
  // snowflake handleStartGame uses for the one-time lobby transition. The
  // fresh wires/infoTokens/validationTokens this pulls are correctly empty
  // (executeNextMission cleared the prior mission's), and it includes
  // localPlayerId, which the overlay-to-board transition needs same as any
  // other live state push.
  await publishGameState(info.gameId, game);
}

async function handlePlaceInfoToken(socket: WebSocket, wireId: string): Promise<void> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  await engine.executePlaceInfoToken(info.gameId, info.playerId, wireId);

  // Broadcast full game state so all players see the new info token
  await publishGameState(info.gameId);
}

async function handleProposeDualCut(socket: WebSocket, targetWireId: string, guessedValue: string): Promise<void> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  const { game: _game, wire, targetPlayer } = await engine.executeProposeDualCut(info.gameId, info.playerId, targetWireId, guessedValue);

  const notification: ServerMessage = {
    type: 'dual_cut_proposed',
    proposingPlayerId: info.playerId,
    targetPlayerId: targetPlayer.id,
    targetWireId: wire.id,
    targetWireRackPosition: wire.rackPosition,
    guessedValue,
  };
  connManager.broadcastToGame(info.gameId, notification);
}

// Each player gets the turn with only the wire values they may see.
function sendTurnResult(gameId: string, turn: Turn, game: Game, updatedWires: Wire[]): void {
  for (const [playerId, playerSocket] of connManager.getGameSockets(gameId)) {
    const response: ServerMessage = { type: 'turn_result', turn, game, updatedWires: buildPlayerView(updatedWires, playerId) };
    sendFrame(playerSocket, JSON.stringify(response));
  }
}

// Announces a finished game and returns its outcome; null while play continues.
function announceGameOver(gameId: string, game: Game, lostReason: string): 'won' | 'explosion' | null {
  if (game.status !== 'won' && game.status !== 'lost') return null;
  const reason = game.status === 'won' ? 'All wires cut!' : lostReason;
  connManager.broadcastToGame(gameId, { type: 'game_over', result: game.status, reason });
  return game.status === 'won' ? 'won' : 'explosion';
}

async function handleRespondDualCut(socket: WebSocket, accepted: boolean): Promise<ActionResult> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  const result = await engine.executeRespondDualCut(info.gameId, info.playerId, accepted);

  if (result.phase === 'completing') {
    const { game, updatedWires } = result;
    // Send the complete board. The one revealed wire is not a rack snapshot.
    await publishGameState(info.gameId, game);

    // Notify the proposer to complete their half of the dual cut
    const pendingWire = updatedWires[0];
    const correctMsg: ServerMessage = {
      type: 'dual_cut_correct',
      targetWireId: pendingWire.id,
      targetWireRackPosition: pendingWire.rackPosition,
      targetWireColor: pendingWire.color!,
    };
    connManager.broadcastToGame(info.gameId, correctMsg);
    return 'success';
  }

  // Fail or game_over
  const { turn, game, updatedWires } = result;
  sendTurnResult(info.gameId, turn, game, updatedWires);

  await publishGameState(info.gameId, game);

  return announceGameOver(info.gameId, game, 'Wrong guess cost the last life!') ?? 'fail';
}

async function handleCompleteDualCut(socket: WebSocket, ownWireId: string): Promise<ActionResult> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  const { turn, game, updatedWires } = await engine.executeCompleteDualCut(info.gameId, info.playerId, ownWireId);

  sendTurnResult(info.gameId, turn, game, updatedWires);

  await publishGameState(info.gameId, game);

  return announceGameOver(info.gameId, game, 'Detonator reached skull!') ?? 'success';
}

async function handleSoloCut(socket: WebSocket, wireValue: string): Promise<ActionResult> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  const { turn, game, updatedWires } = await engine.executeSoloCut(info.gameId, info.playerId, wireValue);

  sendTurnResult(info.gameId, turn, game, updatedWires);

  return announceGameOver(info.gameId, game, 'Detonator reached skull!') ?? 'success';
}

async function handleDoubleDetector(socket: WebSocket, targetWireId: string, targetWireId2: string): Promise<void> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  const { turn, game } = await engine.executeDoubleDetector(info.gameId, info.playerId, targetWireId, targetWireId2);

  // Only the requesting player sees the result detail
  const response: ServerMessage = { type: 'turn_result', turn, game, updatedWires: [] };
  sendFrame(socket, JSON.stringify(response));

  // Others just see that a turn happened (with no wire details)
  connManager.broadcastToGame(info.gameId, { type: 'turn_result', turn: { ...turn, result: null }, game, updatedWires: [] }, info.playerId);
}

async function handleRevealReds(socket: WebSocket): Promise<void> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  const { turn, game, updatedWires } = await engine.executeRevealReds(info.gameId, info.playerId);

  // Broadcast revealed wires — everyone sees red values now (owner sees via 'revealed' status)
  sendTurnResult(info.gameId, turn, game, updatedWires);
}

async function handlePlayerReady(socket: WebSocket): Promise<void> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  const { players } = await engine.executePlayerReady(info.gameId, info.playerId);

  const response: ServerMessage = { type: 'players_updated', players };
  connManager.broadcastToGame(info.gameId, response);
}

// #438 — no bespoke ack. Every other lobby mutation (join, ready) sends
// game_state/players_updated on its own broadcast path; this reuses the
// same one, which is what makes "every player in the lobby sees the
// change without a refresh" true for free rather than something built
// twice.
async function handleUpdatePlayerCount(socket: WebSocket, maxPlayers: number): Promise<void> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  const { game } = await engine.updatePlayerCount(info.gameId, info.playerId, maxPlayers);

  await publishGameState(info.gameId, game);
}

// #329 — the platform validates who may send this and when (captain,
// lobby-only), never what's inside `config` — that shape belongs to
// whichever slot owns the room's game type, and the platform must not
// need to know it to forward it. The basic-shape check (a string/array/
// null could not be a LobbyConfigValue at all) already happened in
// validateMessage above — same split update_player_count uses between
// shape (there) and business rules (here/the engine).
async function handleUpdateLobbyConfig(socket: WebSocket, config: LobbyConfigValue): Promise<void> {
  const info = connManager.getConnectionInfo(socket);
  if (!info) throw new Error('Not connected to a game');

  await withTimeout(engine.assertCanUpdateLobbyConfig(info.gameId, info.playerId), 'assertCanUpdateLobbyConfig');

  connManager.setLobbyConfig(info.gameId, config);
  const update: ServerMessage = { type: 'lobby_config_updated', config };
  connManager.broadcastToGame(info.gameId, update);
}

// Explicit leave and grace expiry share the same transaction and notices.
async function performLeave(gameId: string, playerId: string, socket?: WebSocket): Promise<void> {
  const result = await engine.leaveGame(gameId, playerId);
  // Keep a failed departure retryable, but exclude the leaver from notices.
  if (socket) {
    connManager.removeConnection(socket);
    connManager.cancelPendingLeave(playerId);
  }

  if (result.outcome === 'noop') return;

  if (result.outcome === 'room_closed') {
    // #434 — the reason now varies by cause (a host leaving vs. a Flip
    // departure taking the room below its player floor), decided by the
    // engine rather than hardcoded here — see engine.leaveGame/
    // dispatchFlipMidGameLeave for where each reason string is chosen.
    const notice: ServerMessage = {
      type: 'room_closed',
      reason: result.reason,
    };
    clearRoomTimers(gameId);
    // #329 — the room no longer exists; nothing left to preview a config for.
    connManager.clearLobbyConfig(gameId);

    // deleteGame cascades every player row in the DB, but the in-memory
    // socket bindings survive it — deregister every remaining connection so
    // a stray message against the torn-down room fails safely ("Game not
    // found" / "Player not found", both already safe) instead of quietly
    // operating on ghost state.
    for (const playerSocket of [...connManager.getGameSockets(gameId).values()]) {
      // Drop queued frames for the former seat before sending the terminal
      // notice. Its own retry survives removal of the room and its timers.
      connManager.removeConnection(playerSocket);
      sendFrame(playerSocket, JSON.stringify(notice));
    }
    return;
  }

  // #432 — gameEnded is only ever true for a mid-game departure the
  // per-game dispatch point (engine.leaveGame) decided ends the mission
  // (Wire Game today). Shared by both the explicit leave_game path and the
  // disconnect-grace-window path below — they both funnel through
  // performLeave/engine.leaveGame, so a non-host disconnecting mid-game
  // produces the identical notice a deliberate leave does, just without a
  // client-side warning (there's nothing left connected to warn).
  const notice: ServerMessage = {
    type: 'player_left',
    playerId: result.leftPlayer.id,
    playerName: result.leftPlayer.name,
    gameEnded: result.gameEnded,
  };
  connManager.broadcastToGame(gameId, notice);

  await publishGameState(gameId);
}

// #446 — how long a disconnected player's seat is held before a WS close is
// treated as a leave. Long enough to ride out the reconnects this server
// itself produces routinely (a page reload, a seat switch's own
// disconnect/connect pair — both verified live) and a brief real network
// drop; short enough that a genuine departure doesn't strand the room for
// everyone else for long. 20s covers every reconnect this codebase drives
// today (typically sub-second) with wide margin, without approaching a
// length a still-present human would find the room hanging for.
export const DISCONNECT_GRACE_MS = 20_000;

// #394 (Contract C4) — Flip's turn/pending-action timeout. Placed next to
// DISCONNECT_GRACE_MS deliberately: the two compose into the worst-case
// stall a disconnected player's turn can cause (#446's 20s grace window,
// during which the seat looks live and the turn is still theirs, PLUS this
// timeout once the seat is confirmed gone) — whoever changes one needs to
// see the other.
//
// A judgement call, not a derived number (Caroline, 2026-09-14) — revisit
// after the first full game with real people. Reasoning: the DECISION here
// (hit or freeze) is trivial, but the THINKING behind it isn't — reading
// what's already left the shoe is the whole skill the game is built on
// (press-your-luck), and this is normally played with friends talking to
// each other, often on a call. A short clock (~20s) punishes the ordinary
// act of looking away mid-conversation, and a timer that fires on engaged
// players is one people ask to have removed. Not much longer either:
// capping near a minute total (grace + this) keeps a genuine departure from
// stranding the table for long. C4 only requires the countdown be visible
// ≥10s before it fires; the client shows it for the final 15s, well clear
// of that floor.
export const FLIP_TURN_TIMEOUT_MS = 45_000;

// #394 — dev tooling gets a much LONGER duration, never an exemption
// (Caroline's explicit ruling). Exempting would make the timeout a no-op in
// exactly the environment it's exercised most — the DevPanel seat-switcher
// workflow driving every seat manually — so its first real test would be a
// live game with real players, the same "green proves nothing about the
// thing you care about" pattern this whole session kept running into.
// Overridable via env so the mechanism can be driven deliberately in a few
// seconds during manual testing rather than only ever observed by waiting
// out the full duration.
export const FLIP_DEV_TURN_TIMEOUT_MS = Number(process.env.FLIP_DEV_TURN_TIMEOUT_MS ?? 600_000);

/**
 * #431/#446 — disconnect is treated as a deliberate leave, host and
 * non-host alike (Caroline's ruling: "for now", no reconnect window
 * originally) — but #431 shipping that literally, with zero delay, made
 * this session's OWN reconnects (a reload, a seat switch) indistinguishable
 * from actually leaving: closing a socket to immediately reopen one for the
 * same player hit the identical leaveGame path an explicit leave_game does,
 * host-closes-room included. reconnect.spec.ts, flip-play.spec.ts's
 * reconnect test, and room-entry-flow.spec.ts's host path all failed on
 * exactly this.
 *
 * So a disconnect now ARMS a leave rather than performing one immediately.
 * connection-manager.schedulePendingLeave holds it for DISCONNECT_GRACE_MS;
 * reconnect and grace expiry run in room order and check the current
 * binding before leaving. No branch here (or in the upgrade handler) treats
 * the host differently: the ambiguity a WS close creates is identical for
 * host and non-host, so the window is symmetric. Explicit leave_game
 * skips the grace period and runs in the same order as the room's moves.
 *
 * Called from the WS `close`/`error` handlers in app.ts. Never throws: the
 * socket is already closing, there is nowhere to send an error — and
 * scheduling can't itself fail the way the awaited leave used to.
 */
export function handleDisconnect(socket: WebSocket, closeCode?: number, log?: ActionLogger): void {
  const info = connManager.getConnectionInfo(socket);
  const user = connManager.getAuthenticatedUser(socket);
  const owner = { socket, profileId: user && reconnectKey(user) };
  connManager.removeConnection(socket);
  if (!info || connManager.getPlayerSocket(info.gameId, info.playerId)) return;

  // #462 — a DevPanel seat switch closes the OLD seat's socket with this
  // specific code before immediately opening a new one for a DIFFERENT
  // seat: the old seat is being parked, not left. Arming the normal grace
  // timer for it meant any seat left parked (switched away from, not
  // reconnected) for more than DISCONNECT_GRACE_MS during a longer manual
  // multi-seat QA session was silently dropped from the room with no
  // leave_game ever sent and no UI indication — reported as an apparent
  // data-loss bug in #460 before this was traced back to a real, if
  // dormant, hazard here.
  //
  // Gated on ENABLE_DEV_SEED (the same combined gate every other /dev-only
  // bypass in this codebase uses) so the exemption can only ever be
  // produced by dev tooling: DEV_SEAT_SWITCH_CLOSE_CODE is not something a
  // real player's browser has any reason to ever send, and this check
  // additionally refuses to honor it outside dev regardless. A genuine
  // disconnect — tab close, reload, network drop, crash — always closes
  // with no code or a browser-default one, so it is completely untouched
  // by this branch and gets the exact same window as before. HARD
  // CONSTRAINT (desert-dove): production's window must not change, and this
  // check is what keeps that true regardless of what leaks past the
  // client-side gate.
  const isDevSeatSwitch =
    closeCode === DEV_SEAT_SWITCH_CLOSE_CODE &&
    process.env.ENABLE_DEV_SEED === 'true' &&
    process.env.NODE_ENV !== 'production';
  if (isDevSeatSwitch) return;

  const reclaimed = () => connManager.getPlayerSocket(info.gameId, info.playerId)
    || connManager.hasPendingLeave(info.playerId);
  const expire = roomExpiry(info.gameId, async () => {
    if (!reclaimed()) await performLeave(info.gameId, info.playerId);
  }, (delayMs, retry) => {
    if (!reclaimed()) connManager.schedulePendingLeave(info.playerId, delayMs, retry, owner);
    log?.info({ gameId: info.gameId, playerId: info.playerId }, '[ws] leave-on-disconnect failed');
  });
  connManager.schedulePendingLeave(info.playerId, DISCONNECT_GRACE_MS, expire, owner);

  // #448 — purely informational: they have not left (that only becomes
  // true if the grace window above actually elapses), so remaining clients
  // can show a "give them a moment" indicator rather than nothing at all.
  const reconnectingNotice: ServerMessage = { type: 'player_reconnecting', playerId: info.playerId };
  connManager.broadcastToGame(info.gameId, reconnectingNotice);
}

function sendError(socket: WebSocket, message: string): void {
  const response: ServerMessage = { type: 'error', message };
  sendFrame(socket, JSON.stringify(response));
}
