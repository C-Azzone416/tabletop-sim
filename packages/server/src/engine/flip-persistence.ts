import type { FlipGameState } from '@tabletop/game-flip';
import * as flipGamesDb from '../db/flip-games.js';

// Both writes share the caller's transaction. A missing score must roll back the turn.
export async function saveFlipTransition(
  gameId: string,
  before: FlipGameState,
  after: FlipGameState,
): Promise<void> {
  await flipGamesDb.saveFlipGameState(gameId, after);
  const result = after.lastRoundResult;
  if (!result) return;
  if (before.lastRoundResult?.roundNumber === result.roundNumber) return;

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
}
