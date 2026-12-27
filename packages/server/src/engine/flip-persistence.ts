import type { FlipGameState } from '@tabletop/game-flip';
import * as flipGamesDb from '../db/flip-games.js';

/**
 * A turn or a departure can finish a round. Save the authoritative state first.
 * A failure to record the score history must not invalidate a completed turn.
 */
export async function saveFlipTransition(
  gameId: string,
  before: FlipGameState,
  after: FlipGameState,
): Promise<void> {
  await flipGamesDb.saveFlipGameState(gameId, after);
  const result = after.lastRoundResult;
  if (!result) return;
  if (before.lastRoundResult?.roundNumber === result.roundNumber) return;

  try {
    await flipGamesDb.recordFlipRoundScores(
      gameId,
      result.roundNumber,
      // Departed seats have no score and their player rows are gone.
      after.players
        .filter((player) => player.status !== 'left')
        .map((player) => {
          const breakdown = result.breakdowns?.[player.id] ?? null;
          return {
            playerId: player.id,
            score: result.scores[player.id] ?? 0,
            busted: breakdown?.busted ?? false,
            flip7: result.flip7PlayerId === player.id,
            breakdown,
          };
        }),
    );
  } catch (err) {
    console.error('[flip] failed to record round scores', { gameId, roundNumber: result.roundNumber, err });
  }
}
