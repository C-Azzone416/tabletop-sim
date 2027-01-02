import { GAME_REGISTRY, getGameById, type GameId } from '@tabletop/shared';
import { startFlipGame, startRound } from '@tabletop/game-flip';
import { FLIP_SCENARIOS, isFlipScenarioName } from './flip-scenarios.js';
import { buildFlipScenarioState } from './flip-scenario-states.js';
import * as flipGamesDb from '../db/flip-games.js';
import * as gamesDb from '../db/games.js';
import * as playersDb from '../db/players.js';
import * as profilesDb from '../db/profiles.js';
import * as tokensDb from '../db/tokens.js';
import * as wiresDb from '../db/wires.js';
import { getMigrationsStatus } from '../db/migrations.js';
import * as engine from '../engine/game-engine.js';
import { broadcastGameState } from '../ws/state-broadcaster.js';
import type { Game, GameStatus, Wire } from '@tabletop/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';

// A refusal the caller can act on, answered with its own status and message
// instead of the route's generic 500.
class DevRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function findRequestedGame(request: FastifyRequest): Promise<Game> {
  const { joinCode } = request.body as { joinCode?: string };
  if (!joinCode) throw new DevRequestError(400, 'joinCode is required');

  const game = await gamesDb.getGameByJoinCode(joinCode);
  if (!game) throw new DevRequestError(404, 'Game not found');
  return game;
}

const hasTokens = (status: GameStatus): boolean => status === 'setup' || status === 'active';

// Seeding and inspection tooling. Registers unconditionally: buildApp() is
// responsible for only calling this when ENABLE_DEV_SEED is on outside production.
export function registerDevRoutes(app: FastifyInstance) {
  const devRoute = (
    method: 'GET' | 'POST',
    url: string,
    failure: string,
    handler: (request: FastifyRequest) => Promise<unknown>,
  ) => {
    app.route({
      method,
      url,
      handler: async (request, reply) => {
        try {
          return await handler(request);
        } catch (err) {
          if (err instanceof DevRequestError) return reply.status(err.status).send({ error: err.message });
          app.log.error({ err }, `[${method} ${url}] error`);
          return reply.status(500).send({ error: failure });
        }
      },
    });
  };

  devRoute('POST', '/dev/advance-turn', 'Failed to advance turn', async (request) => {
    const game = await findRequestedGame(request);
    if (game.status !== 'active') throw new DevRequestError(400, 'Game is not active');

    const updatedGame = await engine.advanceTurn(game.id);
    const players = await playersDb.getPlayersByGameId(game.id);
    await broadcastGameState(game.id, updatedGame);

    const currentPlayer = players.find(p => p.id === updatedGame.currentTurnPlayerId);
    return { currentTurnPlayerId: updatedGame.currentTurnPlayerId, playerName: currentPlayer?.name ?? '' };
  });

  const bodyFields = (request: FastifyRequest) => (request.body ?? {}) as Record<string, unknown>;

  const parseIntegerField = (raw: unknown, min: number, max: number, message: string): number => {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
      throw new DevRequestError(400, message);
    }
    return raw;
  };

  const parseMissionParam = (request: FastifyRequest, defaultMission = 1): number => {
    const { mission } = bodyFields(request);
    if (mission === undefined) return defaultMission;
    return parseIntegerField(mission, 1, 8, 'mission must be an integer between 1 and 8');
  };

  // #256 — explicit colour targeting for the near-win / solo-cut-legal dev
  // seeds. 'yellow' is the only other colour they ever need to target
  // (red is never a solo-cut path); every mission below 3 has no yellow
  // wires, so a caller asking for yellow without naming a mission gets
  // mission 3 (the first one that has any) rather than a confusing error.
  type DevSoloCutColor = 'blue' | 'yellow';
  const parseColorParam = (request: FastifyRequest): DevSoloCutColor | undefined => {
    const { color } = bodyFields(request);
    if (color !== undefined && color !== 'blue' && color !== 'yellow') {
      throw new DevRequestError(400, "color must be 'blue' or 'yellow'");
    }
    return color;
  };

  // Backfills a dev info token for every wire that doesn't already have one,
  // and returns how many were created.
  const createMissingTokens = async (gameId: string): Promise<number> => {
    const [wires, existingTokens] = await Promise.all([
      wiresDb.getWiresByGameId(gameId),
      tokensDb.getInfoTokensByGameId(gameId),
    ]);
    const wiresWithTokens = new Set(existingTokens.map(t => t.wireId));

    let created = 0;
    for (const wire of wires) {
      if (wire.value === null || wiresWithTokens.has(wire.id)) continue;
      await tokensDb.createInfoToken(gameId, wire.id, wire.value, true);
      created += 1;
    }
    return created;
  };

  const getOrCreateProfile = async (name: string) => {
    const existing = await profilesDb.getProfileByName(name);
    return existing ?? await profilesDb.createProfile(name);
  };

  // #270 — Dev is always the captain/creator; the rest of DEV_SEED_NAMES
  // fills in join order, so a playerCount of 2 or 3 seeds Dev+Alice or
  // Dev+Alice+Bob rather than all four. Every per-count rule (stand
  // allocation, detonator max) already reads off the actual seated player
  // count in game-engine.ts/wire-dealer.ts — dealWires' wiresPerPlayer
  // lookup and startGame's `players.length - 1` detonator formula were
  // never hardcoded to 4, so seeding fewer players is the entire fix.
  //
  // #370 — 'Erin' is the fifth seat, added for Flip (max 5). Wire Game's
  // own cap is unchanged: the per-count limit is now read off the registry
  // per game type rather than off this array's length, precisely so adding
  // a seat for one game cannot quietly raise another game's maximum.
  const DEV_SEED_NAMES = ['Dev', 'Alice', 'Bob', 'Carol', 'Erin'] as const;

  // #370 — the dev seed's game type. Validated against the registry, which
  // is the same allowlist create_game uses, but via getGameById rather than
  // isAvailableGameId: dev seeding deliberately reaches games that are
  // registered-but-not-yet-available (flip ships `available: false`), which
  // is the whole point of a dev door. Unknown ids are still refused, so a
  // client-supplied value never reaches the game_type column unchecked.
  // This route is already behind the ENABLE_DEV_SEED + non-production gate.
  const parseGameTypeParam = (request: FastifyRequest): GameId => {
    const { gameType = 'wire-game' } = bodyFields(request);
    if (typeof gameType !== 'string' || getGameById(gameType) === undefined) {
      throw new DevRequestError(400, `gameType must be one of: ${GAME_REGISTRY.map(g => g.id).join(', ')}`);
    }
    return gameType as GameId;
  };

  // Bounds come from the registry entry for the game being seeded, not from
  // DEV_SEED_NAMES.length — wire-game caps at 4 and flip at 5, and a shared
  // constant would be wrong for one of them. `players` is accepted as an
  // alias because #370 names the field that way; `playerCount` stays the
  // canonical name since the existing /dev client already sends it.
  const parsePlayerCountParam = (request: FastifyRequest, gameType: GameId): number => {
    const { playerCount, players } = bodyFields(request);
    const raw = playerCount ?? players;
    const entry = getGameById(gameType)!;
    const max = Math.min(entry.maxPlayers, DEV_SEED_NAMES.length);
    if (raw === undefined) return Math.min(max, 4);
    return parseIntegerField(
      raw, entry.minPlayers, max,
      `playerCount must be an integer between ${entry.minPlayers} and ${max} for ${gameType}`,
    );
  };

  // Creates a dev room and fills its seats, Dev first.
  const seatDevPlayers = async (gameType: GameId, playerCount: number) => {
    const [captainName, ...joiningNames] = DEV_SEED_NAMES.slice(0, playerCount);

    const devProfile = await getOrCreateProfile(captainName);
    // #437 — a dev-seeded room keeps its historical capacity (the
    // registry's own ceiling): dev seeding isn't simulating a host's
    // choice, and playerCount already bounds how many are seated.
    const { game, player } = await engine.createGame(
      captainName, gameType, getGameById(gameType)!.maxPlayers, devProfile.id, 'dev_seed',
    );

    const seats = [{ id: player.id, name: captainName as string }];
    const logins = [{ name: captainName as string, profileId: devProfile.id }];
    for (const name of joiningNames) {
      const profile = await getOrCreateProfile(name);
      const { player: joined } = await engine.joinGame(game.joinCode, name, profile.id);
      seats.push({ id: joined.id, name });
      logins.push({ name, profileId: profile.id });
    }

    return {
      gameId: game.id,
      // Ids and names only. Seats can end up in saved game state, which must
      // never hold a profileId.
      seats,
      session: {
        joinCode: game.joinCode,
        profileId: devProfile.id,
        playerName: captainName,
        // Real profileIds for every dev-seeded player, so a dev-mode client can connect via
        // the standard WS auth (profileId + name) as any seat, not just the creator — the
        // seat switcher depends on this shape. Bounded strictly to the names this seed call
        // itself creates/reuses/joins.
        players: logins,
      },
    };
  };

  const seedDevGame = async (mission: number, playerCount: number) => {
    const { gameId, seats, session } = await seatDevPlayers('wire-game', playerCount);

    // startGame now requires every player to have readied up in the lobby;
    // dev seeding skips the real ready flow, so ready everyone up here.
    for (const seat of seats) {
      await engine.executePlayerReady(gameId, seat.id);
    }

    await engine.startGame(gameId, seats[0].id, mission);
    return { gameId, devPlayerId: seats[0].id, response: { ...session, mission } };
  };

  /**
   * #400 — a genuinely dealt opening round, via the engine's own public
   * path rather than a hand-built state.
   *
   * `startFlipGame` picks the first dealer at random and leaves the game
   * awaiting a round; `startRound` deals one face-up card to each player
   * from the dealer's left and hands the turn to the first of them. Going
   * through these two rather than constructing the state means the dev seed
   * cannot drift from what a real game produces — including the opening
   * deal resolving any action card it happens to turn up.
   */
  const dealOpeningRound = (seats: { id: string; name: string }[]) => {
    // Retried because the opening deal legitimately PAUSES when it turns up
    // a Freeze or Flip 3: the flipper owes a target choice before the
    // remaining seats are dealt in. If that lands on the very first card,
    // the seeded table has no cards on it at all — which is the exact
    // symptom #400 is about, just arriving a different way. Live seeding hit
    // it roughly one time in ten.
    //
    // A dev seed exists to produce a good starting table, and the eight
    // named scenarios cover the interrupted cases deliberately, so retrying
    // for a cleanly dealt round is the right trade here. Bounded, and the
    // last attempt is used regardless so this can never spin.
    const deal = () => {
      const fresh = startFlipGame({ players: seats });
      return startRound(fresh, seats[fresh.dealerIndex]!.id);
    };

    let attempt = deal();
    for (let i = 0; i < 10 && !isFullyDealt(attempt); i += 1) {
      attempt = deal();
    }
    return attempt;
  };

  const isFullyDealt = (state: ReturnType<typeof startRound>): boolean =>
    state.dealQueue === null &&
    state.pendingAction === null &&
    state.phase === 'round-in-progress';

  // #370 — a Flip table Caroline can drive immediately: seats filled, a
  // round already dealt and in progress, and (optionally) the shoe stacked
  // for one of the eight scenarios.
  //
  // The state itself is built by the ENGINE, never assembled here: it
  // validates deck conservation and rejects impossible hands, and keeping
  // that knowledge in the engine is what stops the server layer growing
  // rules of its own.
  const seedDevFlipGame = async (playerCount: number, scenario: unknown) => {
    const { gameId, seats, session } = await seatDevPlayers('flip', playerCount);

    // #400 — a plain seed goes through the REAL opening path: startFlipGame
    // then startRound, so every player is dealt their face-up card and play
    // begins to the dealer's left, exactly as a live game does.
    //
    // This previously called buildFlipGameState directly, whose default is
    // `round-in-progress` with the deal already complete — which, with no
    // hands supplied, produced a live round where nobody had cards. That is
    // a state normal play cannot reach, and clicking seed without choosing a
    // scenario is the most obvious action on /dev, so it read as the game
    // being broken.
    //
    // The eight scenarios keep using buildFlipScenarioState: each supplies
    // its own exact hands and shoe by design, and must not be re-dealt.
    const state = isFlipScenarioName(scenario)
      ? buildFlipScenarioState(scenario, seats)
      : dealOpeningRound(seats);

    await flipGamesDb.saveFlipGameState(gameId, state);
    // The room is 'active' rather than 'setup': Flip's seed lands mid-round
    // with the deal already done, so there is something to drive at once.
    await gamesDb.updateGameStatus(gameId, 'active');

    const dealer = state.players[state.dealerIndex];
    return {
      ...session,
      gameType: 'flip' as const,
      scenario: isFlipScenarioName(scenario) ? scenario : null,
      turnPlayerId: state.turnPlayerId,
      // #416 — who is dealing, reported rather than inferable.
      //
      // A plain seed used to build state directly, which left the dealer at
      // seat 0, and callers relied on that. #400 routed the plain seed
      // through the real path (startFlipGame -> startRound), and
      // startFlipGame picks the first dealer AT RANDOM — correctly, since
      // that is what a real game does. That silently broke the assumption
      // and made an E2E 50% flaky.
      //
      // Reporting the dealer is the right fix: the seed should not fake
      // determinism the real game doesn't have, and a caller that needs to
      // know who deals should be told rather than guess.
      dealerId: dealer?.id ?? null,
      dealerName: dealer?.name ?? null,
    };
  };

  // Lands the seeded game at the START of the real opening flow (lobby
  // readied + started, captain's turn, no tokens placed) — drivable
  // seat-by-seat through the seat switcher, same as a real game would be.
  // Use POST /dev/reveal-all-tokens to fast-forward an existing seeded
  // game to the old all-tokens/active state on demand.
  devRoute('POST', '/dev/seed', 'Seed failed', async (request) => {
    // #370 — the endpoint generalises rather than forks: gameType is
    // parsed first because it sets the valid player-count range, and an
    // absent gameType still means wire-game, so every existing caller
    // sending only { mission } is unaffected.
    const gameType = parseGameTypeParam(request);
    const playerCount = parsePlayerCountParam(request, gameType);

    if (gameType === 'flip') {
      const { scenario } = bodyFields(request);
      if (scenario !== undefined && !isFlipScenarioName(scenario)) {
        throw new DevRequestError(400, `scenario must be one of: ${FLIP_SCENARIOS.map(s => s.name).join(', ')}`);
      }
      return seedDevFlipGame(playerCount, scenario);
    }

    return (await seedDevGame(parseMissionParam(request), playerCount)).response;
  });

  // #370 — lets the /dev UI render and validate the stacked-deck buttons
  // before the engine constructor exists. Catalogue only; no game state.
  app.get('/dev/flip-scenarios', async () => ({ scenarios: FLIP_SCENARIOS }));

  type SoloCutScope = { color: string; value: string; wires: Wire[] };

  // #256 — colour-scoped (yellow, #190 Phase B) vs value-scoped (every
  // other non-red colour) hidden-wire selection, shared by positionNearWin
  // and positionSoloCutLegal below. Previously both grouped by
  // (color, value) and picked the alphabetically-first non-red key, which
  // is always a blue group since every mission includes blue — no caller
  // could ever reach the yellow path this way. Selection is explicit now:
  // pass 'yellow' to target it; leave targetColor unset for the
  // longstanding blue-preferred default every existing caller relies on.
  const selectHiddenScope = (wires: Wire[], targetColor?: DevSoloCutColor): SoloCutScope | null => {
    const hidden = wires.filter(w => w.status === 'hidden');
    if (targetColor === 'yellow') {
      // Colour-scoped: any hidden yellow wires, any values — solo-cut
      // legality for yellow is "holds every remaining hidden yellow wire
      // in the game," not a per-value match. Works whether yellow's count
      // is today's placeholder of 1 or #216's eventual higher count.
      const yellowWires = hidden.filter(w => w.color === 'yellow');
      return yellowWires.length > 0 ? { color: 'yellow', value: 'YELLOW', wires: yellowWires } : null;
    }

    // Only 'blue' reaches here — 'yellow' is handled above (colour-scoped)
    // and 'red' is never a solo-cut/near-win path, and those are the only
    // three wire colours (WireColor in packages/shared/src/types.ts), so
    // there's no other colour left to prefer between.
    //
    // Explicit, not an artifact of key ordering: numeric value ascending,
    // never a string/alphabetical sort (which is what let a decimal like
    // "4.1" jump ahead of "5" under the old code).
    const blueWires = hidden.filter(w => w.color === 'blue');
    const [lowest] = [...blueWires].sort((a, b) => Number(a.value) - Number(b.value));
    if (!lowest) return null;
    return { color: 'blue', value: lowest.value!, wires: blueWires.filter(w => w.value === lowest.value) };
  };

  // Hands wires to the Dev player, sorted into their last stand.
  const moveToDevRack = async (wires: Wire[], devPlayerId: string) => {
    const moved = new Set(wires.map(w => w.id));
    const devWires = await wiresDb.getWiresByPlayerId(devPlayerId);
    const stand = Math.max(1, ...devWires.map(w => w.stand));
    const onStand = devWires.filter(w => w.stand === stand);
    const first = onStand.length > 0 ? Math.min(...onStand.map(w => w.rackPosition)) : 1;
    const tiles = [...onStand.filter(w => !moved.has(w.id)), ...wires]
      .sort((a, b) => Number(a.value) - Number(b.value));
    for (const [i, tile] of tiles.entries()) {
      if (!moved.has(tile.id) && tile.rackPosition === first + i) continue;
      await wiresDb.updateWirePlayer(tile.id, devPlayerId, first + i, stand);
    }
  };

  // Positions a freshly-seeded active game one correct solo cut from
  // victory: finds a hidden-wire pair in scope (value-matched for blue and
  // every other non-red/non-yellow colour; any two hidden yellows for the
  // colour-scoped #190 Phase B path), reassigns them to the Dev player,
  // cuts every other hidden blue and yellow wire, and hands Dev the turn. Lets E2E/manual
  // testing exercise the win flow (checklist item 7) via a single real
  // solo_cut instead of an unverified multi-identity turn-ordered solver.
  const positionNearWin = async (gameId: string, devPlayerId: string, targetColor?: DevSoloCutColor): Promise<SoloCutScope> => {
    const wires = await wiresDb.getWiresByGameId(gameId);
    const scope = selectHiddenScope(wires, targetColor);
    if (!scope || (targetColor !== 'yellow' && scope.wires.length < 2)) {
      throw new Error(
        targetColor === 'yellow'
          ? 'No hidden yellow wire available to seed a near-win for this mission'
          : 'No matching non-red wire pair available to seed a near-win for this mission'
      );
    }
    // Yellow's "pair" can be a single wire (matches today's placeholder
    // count of 1, still correct once #216 raises it) — every other colour
    // keeps #165's original >= 2 requirement (already enforced above), so
    // the cut-two-at-once demo is unchanged.
    const pair = scope.wires.slice(0, 2);
    const pairIds = new Set(pair.map(w => w.id));

    await moveToDevRack(pair, devPlayerId);

    for (const w of wires) {
      if (pairIds.has(w.id)) continue;
      if (w.status === 'hidden' && w.color !== 'red') {
        await wiresDb.updateWireStatus(w.id, 'cut');
      }
    }

    await gamesDb.updateCurrentTurn(gameId, devPlayerId);

    return scope;
  };

  const seedForSoloCut = async (request: FastifyRequest, position: typeof positionNearWin) => {
    const color = parseColorParam(request);
    const mission = parseMissionParam(request, color === 'yellow' ? 3 : 1);
    const playerCount = parsePlayerCountParam(request, 'wire-game');

    const { gameId, devPlayerId, response } = await seedDevGame(mission, playerCount);
    await engine.completeSetup(gameId);
    // Auto-generate info tokens for each player's wires so dev games start with full knowledge
    await createMissingTokens(gameId);
    return { response, scope: await position(gameId, devPlayerId, color) };
  };

  devRoute('POST', '/dev/seed-near-win', 'Seed failed', async (request) => {
    const { response, scope } = await seedForSoloCut(request, positionNearWin);
    return { ...response, nearWinValue: scope.value, nearWinColor: scope.color };
  });

  // #165 — mission 1 splits each value's 4 copies across 4 players, so a
  // random /dev/seed deal gives one player all 4 copies of a value (the
  // only way a solo cut is legal per #150) with <1% probability. Forces it
  // deterministically: picks a fully-hidden scope (#256 — value group for
  // blue/other colours, every hidden yellow wire for the colour-scoped
  // #190 Phase B path) and reassigns every wire in it to Dev, mirroring
  // positionNearWin's wire-reassignment trick but for solo-cut legality
  // rather than an immediate win.
  const positionSoloCutLegal = async (gameId: string, devPlayerId: string, targetColor?: DevSoloCutColor): Promise<SoloCutScope> => {
    const wires = await wiresDb.getWiresByGameId(gameId);
    const scope = selectHiddenScope(wires, targetColor);
    if (!scope) {
      throw new Error(
        targetColor === 'yellow'
          ? 'No hidden yellow wire available to seed a legal solo cut for this mission'
          : 'No non-red wire group available to seed a legal solo cut for this mission'
      );
    }

    await moveToDevRack(scope.wires.filter(w => w.playerId !== devPlayerId), devPlayerId);
    return scope;
  };

  devRoute('POST', '/dev/seed-solo-cut-legal', 'Seed failed', async (request) => {
    const { response, scope } = await seedForSoloCut(request, positionSoloCutLegal);
    return { ...response, soloCutValue: scope.value, soloCutColor: scope.color };
  });

  devRoute('POST', '/dev/cleanup', 'Cleanup failed', async (request) => {
    const game = await findRequestedGame(request);
    await gamesDb.deleteGame(game.id);
    return { deleted: true, joinCode: game.joinCode };
  });

  // Fast-forwards an existing dev-seeded game to full-knowledge omniscience
  // on demand: completes any remaining opening-token placement (via the
  // same dev-only completeSetup helper /dev/seed used to run inline) and
  // backfills an info token for every wire that doesn't already have one
  // (skips wires a real action already tokened/revealed, so it's safe to
  // call mid-game too, not just right after seeding).
  devRoute('POST', '/dev/reveal-all-tokens', 'Reveal failed', async (request) => {
    const game = await findRequestedGame(request);
    if (!hasTokens(game.status)) {
      throw new DevRequestError(400, `Cannot reveal tokens for a game in '${game.status}' status`);
    }

    const updatedGame = game.status === 'setup' ? await engine.completeSetup(game.id) : game;
    const tokensCreated = await createMissingTokens(game.id);
    await broadcastGameState(game.id, updatedGame);

    return { joinCode: game.joinCode, tokensCreated, game: updatedGame };
  });

  // #172 — the reveal-all undo: removes only dev-created info tokens
  // (dev_created = TRUE), leaving gameplay-placed tokens untouched. Does
  // NOT revert setup completion — if reveal-all completed setup, that
  // transition is one-way and the game stays active.
  devRoute('POST', '/dev/hide-dev-tokens', 'Hide failed', async (request) => {
    const game = await findRequestedGame(request);
    if (!hasTokens(game.status)) {
      throw new DevRequestError(400, `Cannot hide tokens for a game in '${game.status}' status`);
    }

    const tokensRemoved = await tokensDb.deleteDevInfoTokensByGameId(game.id);
    await broadcastGameState(game.id, game);

    return { joinCode: game.joinCode, tokensRemoved, game };
  });

  // Schema-currency check (#141) — reports whether every migration
  // db/migrate.ts knows about has actually been applied to the DB this
  // server instance is talking to. Wired into the post-deploy staging
  // smoke check so drift (like #140's 6-week-stale staging incident) is
  // caught within one scheduled run instead of waiting for a human to
  // hit a missing column live. Dev-gated like every other /dev/* route —
  // prod is exempt per the #122 pattern (this never runs there).
  devRoute('GET', '/dev/migrations-status', 'Migrations status check failed', getMigrationsStatus);
}
