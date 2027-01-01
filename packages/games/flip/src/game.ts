import { shuffleCards } from '@tabletop/shared';
import { buildFlipDeck, drawFromShoe } from './deck';
import {
  eligibleTargets,
  isDuplicateNumber,
  nextActiveSeatIndex,
  nextSeatedIndex,
  playerIndex,
  requireValidPlayers,
} from './rules';
import { hasSecondChance, isFlip7, scoreHandBreakdown } from './scoring';
import type {
  FlipCardEffect,
  FlipCardInstance,
  FlipGameState,
  FlipPlayerState,
  FlipResolutionEvent,
  FlipRoundResult,
  FlipScoreBreakdown,
  StartFlipGameOptions,
} from './types';

export function startFlipGame(options: StartFlipGameOptions): FlipGameState {
  const players = options.players;
  const random = options.random ?? Math.random;

  requireValidPlayers(players);

  const shoe = shuffleCards(buildFlipDeck(), random);
  const dealerIndex = Math.min(Math.floor(random() * players.length), players.length - 1);

  return {
    players: players.map((player) => ({ ...player, status: 'active', hand: [], totalScore: 0 })),
    dealerIndex,
    roundNumber: 0,
    shoe,
    discard: [],
    phase: 'awaiting-round-start',
    turnPlayerId: null,
    pendingAction: null,
    flip3Stack: [],
    dealQueue: null,
    lastRoundResult: null,
    winnerId: null,
    resolutionLog: [],
  };
}

export function startRound(
  state: FlipGameState,
  dealerPlayerId: string,
  random: () => number = Math.random,
): FlipGameState {
  if (state.phase !== 'awaiting-round-start') {
    throw new Error('a round cannot be started right now');
  }
  const dealer = state.players[state.dealerIndex]!;
  if (dealer.id !== dealerPlayerId) {
    throw new Error("only the dealer can start the round");
  }

  // #434 — a 'left' seat gets no opening card and never becomes turnPlayerId:
  // filtered out of the deal order entirely, not just skipped once reached.
  const afterDealer = state.dealerIndex + 1;
  const order = [...state.players.slice(afterDealer), ...state.players.slice(0, afterDealer)]
    .filter((player) => player.status !== 'left')
    .map((player) => player.id);

  // #434 — 'left' is the one status this reset must NOT touch: busted/frozen
  // are round-scoped (everyone gets a clean 'active' start next round), but
  // a departed player never plays again regardless of how many more rounds
  // this game has.
  const resetPlayers = state.players.map((player) =>
    player.status === 'left'
      ? player
      : { ...player, status: 'active' as const, hand: [] as FlipCardInstance[] },
  );

  return advance(
    {
      ...state,
      players: resetPlayers,
      roundNumber: state.roundNumber + 1,
      phase: 'round-in-progress',
      dealQueue: order,
      turnPlayerId: order[0]!,
      pendingAction: null,
      flip3Stack: [],
      resolutionLog: [],
    },
    random,
  );
}

export function hit(
  state: FlipGameState,
  playerId: string,
  random: () => number = Math.random,
): FlipGameState {
  requireLiveTurn(state, playerId);
  const drawn = drawCardTo({ ...state, resolutionLog: [] }, playerId, random, 'hit');
  return stopForDraw(drawn, playerId) ?? finalizeLiveTurnIfSettled(drawn.state, playerId);
}

export function freeze(
  state: FlipGameState,
  playerId: string,
  random: () => number = Math.random,
): FlipGameState {
  requireLiveTurn(state, playerId);
  const players = updatePlayer(state.players, playerId, { status: 'frozen' });
  return finalizeLiveTurnIfSettled({ ...state, players, resolutionLog: [] }, playerId);
}

export function chooseFreezeTarget(
  state: FlipGameState,
  flipperId: string,
  targetId: string,
  random: () => number = Math.random,
): FlipGameState {
  requirePendingAction(state, flipperId, 'freeze');
  requireEligibleTarget(state, targetId);

  const players = updatePlayer(state.players, targetId, { status: 'frozen' });
  return resumePlay({ ...state, players, pendingAction: null, resolutionLog: [] }, random);
}

export function chooseFlip3Target(
  state: FlipGameState,
  flipperId: string,
  targetId: string,
  random: () => number = Math.random,
): FlipGameState {
  requirePendingAction(state, flipperId, 'flip3');
  requireEligibleTarget(state, targetId);

  const flip3Stack = [...state.flip3Stack, { targetId, remaining: 3 }];
  return resumePlay({ ...state, pendingAction: null, flip3Stack, resolutionLog: [] }, random);
}

/**
 * #434 — removes a non-host player from an in-progress or between-rounds
 * game without ending it (contrast with Wire Game's #432, which ends the
 * mission). The departing seat is never deleted from `players` — indices
 * and `dealerIndex` stay stable — it is marked 'left' instead, which
 * {@link nextActiveSeatIndex}/{@link eligibleTargets} (status === 'active'
 * only) already exclude from turns and targeting, and {@link
 * nextSeatedIndex} (status !== 'left') excludes from ever becoming dealer
 * again. Idempotent: leaving twice is a no-op, not an error, since a
 * disconnect racing an explicit leave_game is a real possibility (#431).
 *
 * Mid-round rulings — Caroline's ruling gave the "confirm, remove, continue"
 * shape; these are this issue's own engine decisions, made because the
 * ruling didn't specify them:
 *
 * - It's their own live turn: treated exactly like a Freeze — the turn
 *   passes to the next active seat. No card is drawn, no risk introduced on
 *   their way out.
 * - They hold a pending action of their own (a drawn Freeze/Flip 3 awaiting
 *   THEIR target choice): the action is cancelled, not auto-resolved by a
 *   self-target. Auto-resolving would deal a self-targeted Flip 3 three
 *   more cards on their way out, risking a cascade (a nested Freeze/Flip 3,
 *   even a Flip 7) for a departure that should be a clean stop. If they
 *   also had an outer Flip 3 chain running (they were the original
 *   flipper), that whole chain is abandoned too — every level's remaining
 *   owed cards are forfeited, not dealt to anyone.
 * - They are the target of an outstanding Flip 3 level someone ELSE is
 *   running (a flip3Stack level with their id, not the flipper): only that
 *   level is closed out — their remaining owed cards forfeited — the rest
 *   of the chain and the flipper's own turn continue untouched.
 * - They are merely an eligible target of someone else's PENDING (not yet
 *   chosen) Freeze/Flip 3: no special handling needed. Once marked 'left'
 *   they simply stop being an eligible target; the flipper — who remains a
 *   legal self-target — always has at least one option.
 *
 * Scoring (#434's other engine substance): finalizeRound skips a 'left'
 * player entirely — no entry in that round's scores/breakdowns, their
 * totalScore never incremented again, and excluded from every win-condition
 * check (crossing 200, tie-break). Their `hand` is cleared here so a round
 * finalizing later never scores cards they can no longer act on. Keeping
 * their COMPLETED-round history for the scoreboard (#471) is the server's job
 * (the engine has no persistence) — see game-engine.ts's Flip dispatch.
 */
export function leaveGame(
  state: FlipGameState,
  playerId: string,
  random: () => number = Math.random,
): FlipGameState {
  const index = playerIndex(state.players, playerId);
  if (state.players[index]!.status === 'left') return state;

  const players = updatePlayer(state.players, playerId, { status: 'left', hand: [] });
  if (state.phase !== 'round-in-progress') {
    const dealerIndex = state.dealerIndex === index ? nextSeatedIndex(players, index) : state.dealerIndex;
    return { ...state, players, dealerIndex, resolutionLog: [] };
  }

  const isTurnPlayer = state.turnPlayerId === playerId;
  const flip3Stack = isTurnPlayer
    ? [] // the whole cascade was theirs to resolve — abandon it entirely,
      // not just the level(s) that happened to target them
    : state.flip3Stack.filter((level) => level.targetId !== playerId);
  const pendingAction = isTurnPlayer ? null : state.pendingAction;
  const dealQueue = state.dealQueue ? state.dealQueue.filter((id) => id !== playerId) : null;

  const current: FlipGameState = { ...state, players, flip3Stack, pendingAction, dealQueue, resolutionLog: [] };

  if (!isTurnPlayer) return current;

  // It was their live turn, or their own pending target choice — either way
  // that's cancelled/abandoned above. Resume exactly as the engine already
  // knows how to: finish the opening deal if one is still running (skipping
  // them, already filtered out of dealQueue), otherwise pass the turn on —
  // which may itself end the round if nobody else is left to act.
  return resumePlay(current, random);
}

// --- internals -------------------------------------------------------------

function requireLiveTurn(state: FlipGameState, playerId: string): void {
  if (state.phase !== 'round-in-progress') throw new Error('no round is in progress');
  if (state.dealQueue !== null) throw new Error('the opening deal has not finished');
  if (state.pendingAction) throw new Error('a target choice is pending');
  if (state.flip3Stack.length > 0) throw new Error('a Flip 3 is still resolving');
  if (state.turnPlayerId !== playerId) throw new Error("it is not this player's turn");
  const player = state.players.find((candidate) => candidate.id === playerId);
  if (!player || player.status !== 'active') throw new Error('player is not active');
}

function requirePendingAction(
  state: FlipGameState,
  flipperId: string,
  kind: 'freeze' | 'flip3',
): void {
  if (state.phase !== 'round-in-progress') throw new Error('no round is in progress');
  if (!state.pendingAction || state.pendingAction.kind !== kind) {
    throw new Error(`no ${kind} target is pending`);
  }
  if (state.turnPlayerId !== flipperId) throw new Error("it is not this player's action to resolve");
}

function requireEligibleTarget(state: FlipGameState, targetId: string): void {
  if (!eligibleTargets(state.players).some((player) => player.id === targetId)) {
    throw new Error('target is not an eligible (active) player');
  }
}

function updatePlayer(
  players: readonly FlipPlayerState[],
  playerId: string,
  changes: Partial<FlipPlayerState>,
): FlipPlayerState[] {
  const index = playerIndex(players, playerId);
  const copy = [...players];
  copy[index] = { ...copy[index]!, ...changes };
  return copy;
}

interface AppliedCard {
  players: readonly FlipPlayerState[];
  discard: readonly FlipCardInstance[];
  effect: FlipCardEffect;
}

function applyCard(
  players: readonly FlipPlayerState[],
  recipientId: string,
  discard: readonly FlipCardInstance[],
  card: FlipCardInstance,
): AppliedCard {
  const { hand } = players[playerIndex(players, recipientId)]!;

  const keepCard = (effect: FlipCardEffect): AppliedCard => ({
    players: updatePlayer(players, recipientId, { hand: [...hand, card] }),
    discard,
    effect,
  });
  const discardCard = (effect: FlipCardEffect): AppliedCard => ({ players, discard: [...discard, card], effect });

  if (card.kind === 'number') {
    if (!isDuplicateNumber(hand, card.value)) {
      return keepCard(isFlip7([...hand, card]) ? 'number-flip7' : 'number-added');
    }
    const secondChance = hand.find(
      (candidate) => candidate.kind === 'action' && candidate.action === 'second-chance',
    );
    if (secondChance) {
      const remaining = hand.filter((candidate) => candidate.id !== secondChance.id);
      return {
        players: updatePlayer(players, recipientId, { hand: remaining }),
        discard: [...discard, card, secondChance],
        effect: 'number-saved',
      };
    }
    return {
      players: updatePlayer(players, recipientId, { hand: [], status: 'busted' }),
      discard: [...discard, ...hand, card],
      effect: 'number-busted',
    };
  }

  if (card.kind === 'modifier') return keepCard('modifier-added');
  if (card.action === 'second-chance') {
    return hasSecondChance(hand) ? discardCard('second-chance-discarded') : keepCard('second-chance-gained');
  }
  return discardCard(card.action === 'freeze' ? 'freeze-drawn' : 'flip3-drawn');
}

interface DrawnCard {
  state: FlipGameState;
  effect: FlipCardEffect;
}

function drawCardTo(
  state: FlipGameState,
  recipientId: string,
  random: () => number,
  context: FlipResolutionEvent['context'],
): DrawnCard {
  const { card, shoe, discard } = drawFromShoe(state.shoe, state.discard, random);
  const applied = applyCard(state.players, recipientId, discard, card);
  const event: FlipResolutionEvent = { targetId: recipientId, card, effect: applied.effect, context };
  return {
    state: {
      ...state,
      players: applied.players,
      shoe,
      discard: applied.discard,
      resolutionLog: [...state.resolutionLog, event],
    },
    effect: applied.effect,
  };
}

/**
 * The result of a draw that stops play: a Flip 7 ends the round, and a Freeze
 * or Flip 3 waits for its target choice. Null when play simply carries on.
 */
function stopForDraw({ state, effect }: DrawnCard, recipientId: string): FlipGameState | null {
  if (effect === 'number-flip7') return finalizeRound(state, recipientId);
  if (effect === 'freeze-drawn') return { ...state, pendingAction: { kind: 'freeze' } };
  if (effect === 'flip3-drawn') return { ...state, pendingAction: { kind: 'flip3' } };
  return null;
}

/**
 * Resolves everything automatic: dealing the opening card queue and
 * processing outstanding Flip 3 levels. Stops (returns) as soon as the round
 * ends, a target choice is needed, or nothing automatic is left to do.
 *
 * #507 — the server's turn-deadline signature (#502/#394) keys on
 * `resolutionLog`'s TRAILING entry to identify the draw behind whatever is
 * currently being timed. That's only correct because every public function
 * that leads here resets `resolutionLog` to `[]` (and nulls
 * `pendingAction`) immediately before calling in — a convention enforced by
 * discipline, not by this function. The two asserts below turn a violation
 * of that convention into a loud failure on entry, instead of a silent
 * stale-signature bug that would only surface later as a mistimed/skipped
 * turn timeout. `pendingAction` truthy on entry and `resolutionLog`
 * non-empty on entry are deliberately checked as two separate cases: a
 * future caller could null one without resetting the other, and either
 * alone reproduces the exact collision #502 fixed.
 */
function advance(state: FlipGameState, random: () => number): FlipGameState {
  if (state.pendingAction) {
    throw new Error(
      'advance() called with a pendingAction already set — the caller must resolve or null it before invoking advance()',
    );
  }
  if (state.resolutionLog.length > 0) {
    throw new Error(
      'advance() called without resetting resolutionLog first — its trailing entry must identify the draw this call performs, not a prior action’s',
    );
  }

  let current = state;

  while (current.phase === 'round-in-progress') {
    // #507 — no longer a live loop check: pendingAction can only be
    // non-null here as a result of the entry assertion above (every
    // internal branch that sets pendingAction returns immediately rather
    // than looping back — see the flip3Stack and dealQueue branches below).
    // Asserted once on entry instead of guarded-and-silently-returned on
    // every iteration; see this function's doc comment.

    if (current.flip3Stack.length > 0) {
      const outerLevels = current.flip3Stack.slice(0, -1);
      const { targetId, remaining } = current.flip3Stack[current.flip3Stack.length - 1]!;
      if (remaining === 0) {
        current = { ...current, flip3Stack: outerLevels };
        continue;
      }

      const drawn = drawCardTo(current, targetId, random, 'flip3');
      const endsLevel = drawn.effect === 'number-busted' || drawn.effect === 'freeze-drawn';
      const flip3Stack = endsLevel ? outerLevels : [...outerLevels, { targetId, remaining: remaining - 1 }];
      current = { ...drawn.state, flip3Stack };

      const stopped = stopForDraw({ state: current, effect: drawn.effect }, targetId);
      if (stopped) return stopped;
      continue;
    }

    if (current.dealQueue !== null) {
      if (current.dealQueue.length === 0) {
        const nextIndex = nextActiveSeatIndex(current.players, current.dealerIndex);
        if (nextIndex === null) {
          return finalizeRound({ ...current, dealQueue: null }, null);
        }
        current = { ...current, dealQueue: null, turnPlayerId: current.players[nextIndex]!.id };
        continue;
      }

      const recipientId = current.dealQueue[0]!;
      const dealQueue = current.dealQueue.slice(1);
      const drawn = drawCardTo({ ...current, turnPlayerId: recipientId }, recipientId, random, 'deal');
      current = { ...drawn.state, dealQueue };

      const stopped = stopForDraw({ state: current, effect: drawn.effect }, recipientId);
      if (stopped) return stopped;
      continue;
    }

    return current;
  }

  return current;
}

/**
 * Carries on once a target choice or a departure has been applied: finishes
 * the opening deal if one is still running, otherwise resolves any Flip 3
 * left and passes the turn on from the player whose turn it was.
 */
function resumePlay(state: FlipGameState, random: () => number): FlipGameState {
  const advanced = advance(state, random);
  return state.dealQueue === null ? finalizeLiveTurnIfSettled(advanced, state.turnPlayerId!) : advanced;
}

/** After a live-turn action fully settles (no pending choice, no Flip 3 left), passes the turn on or ends the round. */
function finalizeLiveTurnIfSettled(state: FlipGameState, flipperId: string): FlipGameState {
  if (state.phase !== 'round-in-progress') return state;
  if (state.pendingAction) return state;
  if (state.flip3Stack.length > 0) return state;

  const index = playerIndex(state.players, flipperId);
  const nextIndex = nextActiveSeatIndex(state.players, index);
  if (nextIndex === null) return finalizeRound(state, null);
  return { ...state, turnPlayerId: state.players[nextIndex]!.id };
}

function finalizeRound(state: FlipGameState, flip7PlayerId: string | null): FlipGameState {
  // #396 — the breakdown is captured HERE, before the hands below are
  // cleared. `scoreHandBreakdown` is the same computation `scoreHand`
  // delegates to, so `total` is the score of record by construction and the
  // two cannot disagree.
  //
  // #434 — a 'left' player is skipped entirely, not scored at 0: they get
  // no entry in `scores`/`breakdowns` at all, so this round's history never
  // mentions them (their hand is already [] from leaveGame, so scoring it
  // would harmlessly total 0 anyway — the point is they must not appear in
  // the round's record, not just score nothing).
  const scores: Record<string, number> = {};
  const breakdowns: Record<string, FlipScoreBreakdown> = {};
  for (const player of state.players) {
    if (player.status === 'left') continue;
    const breakdown = scoreHandBreakdown(player.hand, player.status, player.id === flip7PlayerId);
    breakdowns[player.id] = breakdown;
    scores[player.id] = breakdown.total;
  }

  const discardAdditions = state.players.flatMap((player) => player.hand);
  // #434 — a 'left' player is passed through untouched: no hand to clear
  // (already [] since they left), no status reset (never 'active' again),
  // no score added (they have no entry in `scores` to add).
  const scoredPlayers = state.players.map((player) =>
    player.status === 'left'
      ? player
      : { ...player, hand: [] as FlipCardInstance[], status: 'active' as const, totalScore: player.totalScore + scores[player.id]! },
  );

  const roundResult: FlipRoundResult = { roundNumber: state.roundNumber, scores, flip7PlayerId, breakdowns };
  // #434 — a departed player's stale totalScore must never win the game for
  // them, or count toward whether ANYONE has crossed 200 — excluded from
  // every win-condition computation below, not just from scoring.
  const seated = scoredPlayers.filter((player) => player.status !== 'left');
  const maxTotal = Math.max(...seated.map((player) => player.totalScore));
  const base: FlipGameState = {
    ...state,
    players: scoredPlayers,
    discard: [...state.discard, ...discardAdditions],
    turnPlayerId: null,
    pendingAction: null,
    flip3Stack: [],
    dealQueue: null,
    lastRoundResult: roundResult,
  };

  const leaders = seated.filter((player) => player.totalScore === maxTotal);
  const maxRoundScore = Math.max(...leaders.map((player) => scores[player.id]!));
  const roundLeaders = leaders.filter((player) => scores[player.id] === maxRoundScore);
  if (maxTotal >= 200 && roundLeaders.length === 1) {
    return { ...base, phase: 'game-over', winnerId: roundLeaders[0]!.id };
  }

  // Nobody has reached 200, or the leaders are still tied even on the final
  // round's score: play another full round.
  return {
    ...base,
    dealerIndex: nextSeatedIndex(scoredPlayers, state.dealerIndex),
    phase: 'awaiting-round-start',
    winnerId: null,
  };
}
